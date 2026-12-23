/* Small Plotter browser application. */

const PEN_DOWN = ["M280 P0 S115", "G4 P25"];
const PEN_UP = ["M280 P0 S95", "G4 P25"];
const JOB_START = ["M280 P0 S95", "G4 P60", "G28 ; home axes with the pen lifted"];
const JOB_END = ["M280 P0 S50", "G4 P40", "G28", "M84"];

const INK = "#4a6cf7";
const SOURCE_SIZE = 480; // px; square raster used for selfie squiggling
const ERASER_RADIUS = 0.025; // normalized canvas radius (about 12px on a 480px canvas)
const DEFAULT_SQUIGGLE_LIMITS = { lines: 60, amp: 3 };
const SELFIE_SQUIGGLE_LIMITS = { lines: 45, amp: 1.5 };
const FILL_RASTER = 480; // px; offscreen raster the fill tool flood-fills
const FILL_SPACING = 10; // px between hatch lines on that raster (~2.5mm on the default bed)
const FILL_EDGE_GAP = -0.5; // px along an imported fill's hatch line between its endpoint and the shape edge: negative extends past the edge, into the outline (skin overlap)
const FILL_CONNECT_MAX = 4 * FILL_SPACING; // px along the boundary an imported fill's hatch connector may run before the pen lifts instead
const PLOT_FILENAME = "small-plotter.gcode";
const SAVED_DRAWINGS_KEY = "smallPlotter.savedDrawings.v1";
const APP_SETTINGS_KEY = "smallPlotter.settings.v1";
const PERSISTED_SETTING_IDS = [
  "duetEndpoint", "workWidth", "workHeight", "drawFeed", "travelFeed",
  "startAfterUpload", "gallerySort",
];

const state = {
  strokes: [],
  activeStroke: null,
  undoStack: [],
  redoStack: [],
  canvasSize: 0,
  sourceImage: null, // ImageData driving the squiggle sliders
  previewGcode: "",
  toastTimer: null,
  sendInProgress: false,
  drawingTool: "pencil",
  shapeStart: null,
  eraserStartStrokes: null,
  eraserLastPoint: null,
  eraserChanged: false,
  galleryDrawing: null,
  galleryCopyDirty: false,
  premadeSource: null,
  selection: [], // strokes currently selected with the select tool
  selectDrag: null, // in-progress move/resize/rotate drag, or null
  groupFrames: {}, // per-group selection-box frame {angle, cxMm, cyMm, wMm, hMm}, so the box stays rotated with the group
  importSeq: 0, // counts imports, for unique group ids
  galleryDrawings: [],
  galleryDeleteMode: false,
  adminUnlocked: false,
  selfieSize: "3:4",
  selfieOriginal: null, // last capture as taken
  selfieRemoved: null, // background-removed copy of it, computed on demand
  selfieRemovalPromise: null, // in-flight/cached removal for the current capture
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));
const canvas = $("#drawCanvas");
const ctx = canvas.getContext("2d");
const plottingBed = $("#plottingBed");
const drawButton = $("#drawButton");
const undoButton = $("#undoButton");
const redoButton = $("#redoButton");
const clearButton = $("#clearButton");
const adminButton = $("#adminButton");
const adminPanel = $("#adminPanel");
const gcodeButton = $("#gcodeButton");
const downloadButton = $("#downloadButton");
const gcodePanel = $("#gcodePanel");
const squigglePanel = $("#squigglePanel");
const cameraVideo = $("#cameraVideo");
const snapButton = $("#snapButton");
const saveDrawingButton = $("#saveDrawingButton");
const toast = $("#toast");

function restoreAppSettings() {
  let stored;
  try { stored = JSON.parse(localStorage.getItem(APP_SETTINGS_KEY)); } catch { return; }
  if (!stored || typeof stored !== "object") return;
  for (const id of PERSISTED_SETTING_IDS) {
    const input = document.getElementById(id);
    if (!input || !(id in stored)) continue;
    if (input.type === "checkbox") input.checked = Boolean(stored[id]);
    else input.value = String(stored[id]);
  }
}

function saveAppSettings() {
  const settings = {};
  for (const id of PERSISTED_SETTING_IDS) {
    const input = document.getElementById(id);
    if (input) settings[id] = input.type === "checkbox" ? input.checked : input.value;
  }
  try { localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(settings)); }
  catch (error) { logLine("APP", `could not save settings: ${error.message || error}`); }
}

restoreAppSettings();

function safeNumber(value, fallback, minimum = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum ? number : fallback;
}

function dimensions() {
  return {
    width: safeNumber($("#workWidth").value, 118, 1),
    height: safeNumber($("#workHeight").value, 118, 1),
  };
}

function feeds() {
  return {
    draw: safeNumber($("#drawFeed").value, 18000, 1),
    travel: safeNumber($("#travelFeed").value, 30000, 1),
  };
}

function formatMm(number, precision = 2) {
  return Number(number.toFixed(precision)).toString();
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function plotPoint(point) {
  const { width, height } = dimensions();
  // Canvas Y grows down; machines normally home to the lower-left origin.
  return { x: point.x * width, y: (1 - point.y) * height };
}

function strokeLength(stroke) {
  let total = 0;
  for (let i = 1; i < stroke.length; i += 1) total += distance(plotPoint(stroke[i - 1]), plotPoint(stroke[i]));
  return total;
}

// Ramer–Douglas–Peucker removes redundant pointer samples while retaining corners.
function simplifyStroke(points, tolerance = 0.0012) {
  if (points.length < 3) return points;
  const start = points[0];
  const end = points[points.length - 1];
  const lineLength = distance(start, end);
  let furthestDistance = 0;
  let furthestIndex = 0;

  for (let i = 1; i < points.length - 1; i += 1) {
    const point = points[i];
    const pointDistance = lineLength === 0
      ? distance(point, start)
      : Math.abs((end.y - start.y) * point.x - (end.x - start.x) * point.y + end.x * start.y - end.y * start.x) / lineLength;
    if (pointDistance > furthestDistance) {
      furthestDistance = pointDistance;
      furthestIndex = i;
    }
  }

  if (furthestDistance > tolerance) {
    const left = simplifyStroke(points.slice(0, furthestIndex + 1), tolerance);
    const right = simplifyStroke(points.slice(furthestIndex), tolerance);
    return left.slice(0, -1).concat(right);
  }
  return [start, end];
}

// Chaikin corner cutting rounds the polyline so plotted strokes match the
// smooth curve shown on screen.
function chaikin(points, iterations = 2) {
  let pts = points;
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    if (pts.length < 3) return pts;
    const out = [pts[0]];
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i];
      const b = pts[i + 1];
      out.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 });
      out.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 });
    }
    out.push(pts[pts.length - 1]);
    pts = out;
  }
  return pts;
}

function smoothStroke(points) {
  // Simplify first so smoothing rounds real corners, not pointer jitter;
  // the final pass drops the near-collinear points Chaikin introduces.
  return simplifyStroke(chaikin(simplifyStroke(points)), 0.0004);
}

function cloneStroke(stroke) {
  const copy = stroke.map((point) => ({ x: point.x, y: point.y }));
  if (stroke.shape) copy.shape = true;
  if (stroke.squiggle) copy.squiggle = true;
  if (stroke.group) copy.group = stroke.group;
  if (stroke.splitIds) copy.splitIds = [...stroke.splitIds];
  return copy;
}

function cloneStrokes(strokes) {
  return strokes.map(cloneStroke);
}

function serializeStrokes(strokes) {
  return strokes.map((stroke) => ({
    points: stroke.map((point) => ({ x: point.x, y: point.y })),
    shape: Boolean(stroke.shape),
    ...(stroke.group ? { group: stroke.group } : {}),
    ...(Array.isArray(stroke.splitIds) && stroke.splitIds.length ? { splitIds: [...stroke.splitIds] } : {}),
  }));
}

function deserializeStrokes(strokes) {
  if (!Array.isArray(strokes)) return [];
  return strokes.map((savedStroke) => {
    const stroke = (savedStroke.points || []).map((point) => ({ x: Number(point.x), y: Number(point.y) }));
    if (savedStroke.shape) stroke.shape = true;
    if (typeof savedStroke.group === "string" && savedStroke.group) stroke.group = savedStroke.group;
    if (Array.isArray(savedStroke.splitIds)) {
      const ids = savedStroke.splitIds.filter((id) => typeof id === "string");
      if (ids.length) stroke.splitIds = ids;
    }
    return stroke;
  }).filter((stroke) => stroke.length > 0);
}

/* ---------- views ---------- */

const views = {
  splash: $("#viewSplash"),
  draw: $("#viewDraw"),
  selfie: $("#viewSelfie"),
  premade: $("#viewPremade"),
};

function showView(name) {
  for (const [viewName, element] of Object.entries(views)) element.classList.toggle("hidden", viewName !== name);
  if (name === "selfie") startCamera();
  else stopCamera();
  if (name === "draw") resizeCanvas();
  if (name === "premade") {
    loadPremades();
    loadGallery();
  }
}

/* ---------- drawing canvas ---------- */

function normalizedEventPoint(event) {
  const bounds = canvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
    y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
  };
}

function resizeCanvas() {
  const rect = plottingBed.getBoundingClientRect();
  if (!rect.width) return; // view is hidden
  const ratio = Math.max(window.devicePixelRatio || 1, 1);
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  canvas.style.width = `${rect.width}px`;
  canvas.style.height = `${rect.height}px`;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  state.canvasSize = rect.width;
  render();
}

function drawStrokeOn(targetContext, size, stroke, lineWidth = 1.35) {
  if (!stroke.length) return;
  targetContext.strokeStyle = INK;
  targetContext.lineWidth = lineWidth;
  targetContext.lineJoin = "round";
  targetContext.lineCap = "round";
  targetContext.beginPath();
  if (stroke.length === 1) {
    targetContext.fillStyle = INK;
    targetContext.arc(stroke[0].x * size, stroke[0].y * size, Math.max(.68, lineWidth / 2), 0, Math.PI * 2);
    targetContext.fill();
    return;
  }
  if (stroke.shape) {
    targetContext.moveTo(stroke[0].x * size, stroke[0].y * size);
    for (let index = 1; index < stroke.length; index += 1) {
      targetContext.lineTo(stroke[index].x * size, stroke[index].y * size);
    }
    targetContext.stroke();
    return;
  }
  // Quadratic curves through segment midpoints keep the live line smooth.
  targetContext.moveTo(stroke[0].x * size, stroke[0].y * size);
  for (let i = 1; i < stroke.length - 1; i += 1) {
    const midX = (stroke[i].x + stroke[i + 1].x) / 2 * size;
    const midY = (stroke[i].y + stroke[i + 1].y) / 2 * size;
    targetContext.quadraticCurveTo(stroke[i].x * size, stroke[i].y * size, midX, midY);
  }
  const last = stroke[stroke.length - 1];
  targetContext.lineTo(last.x * size, last.y * size);
  targetContext.stroke();
}

function drawStroke(stroke) {
  drawStrokeOn(ctx, state.canvasSize, stroke);
}

function render() {
  ctx.clearRect(0, 0, state.canvasSize, state.canvasSize);
  state.strokes.forEach((stroke) => drawStroke(stroke));
  if (state.activeStroke) drawStroke(state.activeStroke);
  // Selection box with resize handles, like an image in a doc. The box
  // is drawn in the group's own frame, so it turns with the group when
  // the group is rotated instead of staying upright.
  const geom = selectionGeometry();
  if (geom) {
    ctx.save();
    ctx.strokeStyle = "#2563eb";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    geom.corners.forEach((corner, index) => {
      if (index === 0) ctx.moveTo(corner.x, corner.y);
      else ctx.lineTo(corner.x, corner.y);
    });
    ctx.closePath();
    ctx.stroke();
    ctx.setLineDash([]);
    for (const handle of geom.handles) {
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#2563eb";
      ctx.lineWidth = 1.5;
      ctx.fillRect(handle.x - 5, handle.y - 5, 10, 10);
      ctx.strokeRect(handle.x - 5, handle.y - 5, 10, 10);
    }
    // Rotation handle: a circle joined to the box by a line, with a
    // curved arrow inside it.
    const rot = geom.rotation;
    if (rot) {
      ctx.strokeStyle = "#2563eb";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(rot.edgeX, rot.edgeY);
      ctx.lineTo(rot.x, rot.y);
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(rot.x, rot.y, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // 270-degree clockwise arc, with an arrowhead at its end.
      const r = 3.2, a0 = Math.PI * 0.5, a1 = Math.PI * 2;
      ctx.beginPath();
      ctx.arc(rot.x, rot.y, r, a0, a1);
      ctx.stroke();
      const ex = rot.x + r * Math.cos(a1), ey = rot.y + r * Math.sin(a1);
      const tx = -Math.sin(a1), ty = Math.cos(a1);
      const bx = ex - tx * 3, by = ey - ty * 3;
      const px = -ty, py = tx;
      ctx.fillStyle = "#2563eb";
      ctx.beginPath();
      ctx.moveTo(ex, ey);
      ctx.lineTo(bx + px * 1.8, by + py * 1.8);
      ctx.lineTo(bx - px * 1.8, by - py * 1.8);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }
}

function updateUi() {
  const hasStrokes = state.strokes.length > 0;
  const squiggleMode = Boolean(state.sourceImage);
  // Saved gallery drawings are opened as editable working copies. Their
  // original records remain untouched unless this copy is explicitly saved,
  // which always creates a new drawing ID.
  const readonly = squiggleMode;
  drawButton.disabled = !hasStrokes;
  undoButton.disabled = readonly || !state.undoStack.length;
  redoButton.disabled = readonly || !state.redoStack.length;
  clearButton.disabled = readonly || !hasStrokes;
  downloadButton.disabled = !hasStrokes;
  saveDrawingButton.disabled = readonly || !hasStrokes;
  saveDrawingButton.classList.toggle("hidden", readonly);
  $("#drawingTools").classList.toggle("hidden", readonly);
  $(".shortcut-help").classList.toggle("hidden", readonly);
  $(".canvas-actions").classList.toggle("hidden", readonly);
  plottingBed.classList.toggle("readonly", readonly);
  // Squiggle jobs carry thousands of points; only build the preview text
  // while the panel is actually showing it.
  if (gcodePanel.classList.contains("open")) refreshGcodePreview();
}

function refreshGcodePreview() {
  state.previewGcode = state.strokes.length ? generateGcode() : "";
  $("#gcodePreview").textContent = state.previewGcode || "Start drawing to see the generated G-code.";
  const artworkLength = state.strokes.reduce((sum, stroke) => sum + strokeLength(stroke), 0);
  $("#gcodeMeta").textContent = state.previewGcode ? `${state.previewGcode.split("\n").length} lines · ${formatMm(artworkLength, 1)} mm drawing` : "No G-code yet";
}

/* ---------- gcode ---------- */

function penUp(lines) { lines.push(...PEN_UP); }
function penDown(lines) { lines.push(...PEN_DOWN); }

function plotReadyStroke(stroke) {
  // Squiggle lines are already smooth sine curves — rounding them again only
  // bloats the job. Shape strokes also keep their exact corners/curves.
  return stroke.squiggle || stroke.shape ? simplifyStroke(stroke, 0.0004) : smoothStroke(stroke);
}

// A split id marks pieces cut from one line by clipping or erasing: the
// gap between them is occluded, off the bed, or erased. The prefix keeps
// each cutter's ids distinct from the importer's "hlr-" ids. The job
// lifts between every stroke anyway, so the ids are bookkeeping that
// keeps the pieces' relationship through undo, erasing and saves.
let splitSeq = 0;
function tagSplitPieces(pieces, prefix) {
  if (pieces.length < 2) return pieces;
  const id = `${prefix}-${++splitSeq}`;
  for (const piece of pieces) {
    if (!piece.splitIds) piece.splitIds = [];
    piece.splitIds.push(id);
  }
  return pieces;
}

// Order strokes greedily by proximity so travel moves stay short:
// starting from the first stroke in the original order, repeatedly take
// the remaining stroke whose start or end is closest to the pen. An
// imported SVG can carry thousands of paths in document order, which
// would otherwise send the pen jumping across the bed between them.
// Returns a new array; the input and its strokes are not modified.
// Reversal is left to the caller, which reverses a stroke when its end
// faces the pen; this function assumes the stroke is drawn from its
// nearer end, so the pen ends at the far end.
function orderByNearestNeighbour(strokes) {
  const drawable = strokes.filter((stroke) => stroke.length > 0);
  if (drawable.length <= 1) return drawable.slice();
  const entries = drawable.map((stroke) => ({
    stroke,
    start: plotPoint(stroke[0]),
    end: plotPoint(stroke[stroke.length - 1]),
    used: false,
  }));
  // Spatial bucket grid over the endpoints. Scanning every remaining
  // stroke for each pick is O(S^2) — far too slow for a big import.
  // Buckets keep the same greedy rule — always the nearest unused
  // endpoint — but the search only visits cells near the pen. Rings
  // expand until the next ring's closest possible point is farther
  // than the best already found, so the pick is still the exact
  // nearest neighbour, not an approximation.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const e of entries) {
    for (const p of [e.start, e.end]) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  const side = Math.max(2, Math.min(256, Math.ceil(Math.sqrt(entries.length * 2))));
  const cell = Math.max((maxX - minX) / side, (maxY - minY) / side, 1e-9);
  const cols = Math.max(1, Math.ceil((maxX - minX) / cell) + 1);
  const rows = Math.max(1, Math.ceil((maxY - minY) / cell) + 1);
  const buckets = new Map();
  const cellOf = (p) => ({
    cx: Math.max(0, Math.min(cols - 1, Math.floor((p.x - minX) / cell))),
    cy: Math.max(0, Math.min(rows - 1, Math.floor((p.y - minY) / cell))),
  });
  entries.forEach((e, i) => {
    for (const key of new Set([cellOf(e.start), cellOf(e.end)].map((c) => c.cy * cols + c.cx))) {
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(i);
    }
  });
  const ordered = [];
  // First stroke: no known pen position, keep the original order.
  let current = entries[0];
  current.used = true;
  ordered.push(current.stroke);
  let pen = current.end;
  let remaining = entries.length - 1;
  while (remaining > 0) {
    const penCell = cellOf(pen);
    let best = null;
    let bestDistance = Infinity;
    let bestFromStart = true;
    // Examine rings around the pen cell. A cell at Chebyshev distance k
    // can hold a point no closer than (k-1)*cell, so once the best found
    // beats that bound for the next ring, no farther cell can win.
    for (let ring = 0; ; ring++) {
      for (let cy = penCell.cy - ring; cy <= penCell.cy + ring; cy++) {
        if (cy < 0 || cy >= rows) continue;
        for (let cx = penCell.cx - ring; cx <= penCell.cx + ring; cx++) {
          if (cx < 0 || cx >= cols) continue;
          if (Math.max(Math.abs(cx - penCell.cx), Math.abs(cy - penCell.cy)) !== ring) continue;
          const bucket = buckets.get(cy * cols + cx);
          if (!bucket) continue;
          for (const i of bucket) {
            const e = entries[i];
            if (e.used) continue;
            const toStart = distance(pen, e.start);
            if (toStart < bestDistance) { bestDistance = toStart; best = e; bestFromStart = true; }
            const toEnd = distance(pen, e.end);
            if (toEnd < bestDistance) { bestDistance = toEnd; best = e; bestFromStart = false; }
          }
        }
      }
      if (best && bestDistance <= ring * cell) break;
      if (ring > cols + rows) break; // unreachable: a best always exists while remaining > 0
    }
    current = best;
    current.used = true;
    ordered.push(current.stroke);
    remaining--;
    // The caller draws from the nearer end, so the pen ends at the far end.
    // (On a tie the caller draws from the start, matching the <= here.)
    pen = bestFromStart ? current.end : current.start;
  }
  return ordered;
}

// A select drag may hang an import partly off the bed; only the on-bed
// part plots. Clip each stroke to the [0,1] bed (a one-point tap passes
// through when it is on the bed and is dropped when it is off it) and
// copy the stroke's flags onto each piece, so the job never gets
// negative or beyond-bed coordinates.
function clipStrokeToBed(stroke) {
  if (stroke.length === 1) {
    const p = stroke[0];
    return p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 ? [stroke] : [];
  }
  const pieces = PlotterSvg.clipPolyline(stroke).map((piece) => {
    if (stroke.shape) piece.shape = true;
    if (stroke.squiggle) piece.squiggle = true;
    if (stroke.group) piece.group = stroke.group;
    if (stroke.splitIds) piece.splitIds = [...stroke.splitIds];
    return piece;
  });
  // A stroke the bed clips into pieces leaves an off-bed gap between
  // them; tag the pieces so the relationship survives the clip.
  return tagSplitPieces(pieces, "bed");
}

function generateGcode() {
  const { width, height } = dimensions();
  const { draw, travel } = feeds();
  const date = new Date().toISOString();
  const lines = [
    "; Generated by Small Plotter",
    `; ${date}`,
    `; Drawing area: ${formatMm(width)} x ${formatMm(height)} mm`,
    `; Strokes: ${state.strokes.length}`,
    "G90 ; absolute positioning",
    ...JOB_START,
  ];

  // Order strokes by proximity so the pen travels to the nearest
  // remaining stroke instead of jumping across the bed in import order,
  // and crop off-bed parts here, not on the canvas: the canvas keeps
  // the whole import (so it can be dragged back), the job only plots
  // what is on the paper. Neither reorders the editable canvas strokes.
  const clippedStrokes = orderByNearestNeighbour(state.strokes).flatMap(clipStrokeToBed);

  let penPosition = null;
  clippedStrokes.forEach((originalStroke, index) => {
    let stroke = plotReadyStroke(originalStroke);
    // Start each stroke at whichever end is nearer the pen, instead of
    // always travelling back to the same edge. Squiggle lines already
    // plotted serpentine-style; now every stroke does, which is what
    // makes the nearest-neighbour ordering above pay off.
    if (penPosition && stroke.length > 1) {
      const toStart = distance(penPosition, plotPoint(stroke[0]));
      const toEnd = distance(penPosition, plotPoint(stroke[stroke.length - 1]));
      if (toEnd < toStart) stroke = stroke.slice().reverse();
    }
    const first = plotPoint(stroke[0]);
    lines.push(`; stroke ${index + 1}`);
    lines.push(`G0 X${formatMm(first.x)} Y${formatMm(first.y)} F${Math.round(travel)}`);
    penDown(lines);

    // A tap still receives a short down/up sequence without a potentially zero move.
    for (let pointIndex = 1; pointIndex < stroke.length; pointIndex += 1) {
      const point = plotPoint(stroke[pointIndex]);
      lines.push(`G1 X${formatMm(point.x)} Y${formatMm(point.y)} F${Math.round(draw)}`);
    }
    penPosition = plotPoint(stroke[stroke.length - 1]);
    penUp(lines);
  });

  lines.push(...JOB_END, "; End of Small Plotter job");
  return `${lines.join("\n")}\n`;
}

/* ---------- application log ---------- */

const logBuffer = [];

function logLine(level, ...parts) {
  const time = new Date().toISOString().slice(11, 23);
  const text = parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ");
  logBuffer.push(`[${time}] ${level.padEnd(6)} ${text}`);
  if (logBuffer.length > 500) logBuffer.shift();
  $("#logsMeta").textContent = `${logBuffer.length} entries`;
  const output = $("#logsOutput");
  if (!output.classList.contains("hidden")) {
    output.textContent = logBuffer.join("\n");
    output.scrollTop = output.scrollHeight;
  }
}

for (const level of ["warn", "error"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => { logLine(level.toUpperCase(), ...args); original(...args); };
}
window.addEventListener("error", (event) => logLine("ERROR", `${event.message} @ ${event.filename}:${event.lineno}`));
window.addEventListener("unhandledrejection", (event) => logLine("ERROR", "Unhandled rejection:", String(event.reason)));

/* ---------- toast + status ---------- */

function showToast(message, type = "") {
  clearTimeout(state.toastTimer);
  toast.textContent = message;
  toast.className = `toast show ${type}`.trim();
  state.toastTimer = setTimeout(() => { toast.className = "toast"; }, 4300);
  logLine(type === "error" ? "ERROR" : "TOAST", message);
}

function setMachineStatus(message, mode = "") {
  $("#statusText").textContent = message;
  $("#machineStatus").className = `machine-status ${mode}`.trim();
  logLine("STATUS", message);
}

/* ---------- Duet upload ---------- */

const duetTransportModes = new Map();
let duetRequestSequence = 0;

function requestDescription(url) {
  const safeUrl = new URL(url, window.location.href);
  if (safeUrl.searchParams.has("password")) safeUrl.searchParams.set("password", "[redacted]");
  if (safeUrl.searchParams.has("gcode")) {
    const gcode = safeUrl.searchParams.get("gcode") || "";
    safeUrl.searchParams.set("gcode", `[${gcode.length} chars]`);
  }
  return `${safeUrl.origin}${safeUrl.pathname}${safeUrl.search}`;
}

function isSameOrigin(target) {
  return window.location.protocol !== "file:" && target.origin === window.location.origin;
}

async function readDuetResponse(response) {
  const text = await response.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { return text; }
}

function baseUrlFromEndpoint() {
  let input = $("#duetEndpoint").value.trim().replace(/\/+$/, "");
  if (!input) throw new Error("Enter your Duet board address first.");
  if (!/^https?:\/\//i.test(input)) input = `http://${input}`;
  let url;
  try { url = new URL(input); } catch { throw new Error("Enter a complete address, e.g. http://192.168.1.42"); }
  if (!/^https?:$/.test(url.protocol)) throw new Error("The board address must start with http:// or https://");
  // The rr_* paths are appended automatically; tolerate a pasted /rr_upload.
  url.pathname = url.pathname.replace(/\/rr_upload$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function autoFileName() {
  return PLOT_FILENAME;
}

async function requestDuet(url, options = {}) {
  const target = new URL(url, window.location.href);
  const method = (options.method || "GET").toUpperCase();
  const sameOrigin = isSameOrigin(target);
  const requestId = ++duetRequestSequence;
  const idempotent = options.idempotent ?? method === "GET";
  const maxAttempts = options.maxAttempts || (idempotent ? 3 : 1);
  const fetchOptions = { ...options };
  delete fetchOptions.maxAttempts;
  delete fetchOptions.idempotent;

  // Probe CORS with an idempotent GET before any upload. When M586 permits
  // this page's origin we can read and validate Duet responses. A direct
  // file:// page usually falls back to an opaque request instead.
  let mode = sameOrigin ? "same-origin" : duetTransportModes.get(target.origin);
  let probingCors = !mode && idempotent;
  if (!mode) mode = probingCors ? "cors" : "no-cors";

  for (let attempt = 1; ; attempt += 1) {
    const startedAt = performance.now();
    logLine("NET", `#${requestId} ${method} ${requestDescription(target)} mode=${mode} attempt=${attempt}/${maxAttempts}`);
    try {
      const response = await fetch(target.href, {
        ...fetchOptions,
        mode,
        credentials: sameOrigin ? "same-origin" : "omit",
        cache: "no-store",
      });
      const elapsed = Math.round(performance.now() - startedAt);
      if (!sameOrigin) duetTransportModes.set(target.origin, mode);
      probingCors = false;
      if (response.type === "opaque") {
        logLine("NET", `#${requestId} dispatched; opaque response after ${elapsed}ms`);
        return { opaque: true };
      }
      logLine("NET", `#${requestId} HTTP ${response.status} after ${elapsed}ms`);
      if (!response.ok) throw new Error(`Duet returned HTTP ${response.status}`);
      return await readDuetResponse(response);
    } catch (error) {
      const elapsed = Math.round(performance.now() - startedAt);
      logLine("NET", `#${requestId} failed after ${elapsed}ms: ${error.name || "Error"}: ${error.message || error}`);

      // A CORS failure and a network failure are both exposed as TypeError.
      // Falling back is safe here because probes are GET-only. POST and M32
      // are never speculatively repeated by this helper.
      if (!sameOrigin && probingCors && mode === "cors") {
        probingCors = false;
        mode = "no-cors";
        duetTransportModes.set(target.origin, mode);
        logLine("NET", `#${requestId} readable CORS unavailable; switching this board to opaque transport`);
        continue;
      }
      if (attempt >= maxAttempts) throw error;
      const backoffMs = 350 * attempt;
      logLine("NET", `#${requestId} retrying idempotent request in ${backoffMs}ms`);
      await wait(backoffMs);
    }
  }
}

async function connectToDuet(baseUrl) {
  const password = $("#duetPassword").value;
  if (!password) {
    logLine("NET", "warming Duet connection via rr_upload");
    return requestDuet(`${baseUrl}/rr_upload`, { method: "GET" });
  }
  const url = new URL(`${baseUrl}/rr_connect`);
  url.searchParams.set("password", password);
  logLine("NET", "authenticating passworded Duet session via rr_connect");
  const result = await requestDuet(url, { method: "GET" });
  if (!result.opaque && Number(result.err) !== 0) throw new Error("Duet rejected that password.");
  return result;
}

let crc32Table;

function crc32(bytes) {
  if (!crc32Table) {
    crc32Table = Array.from({ length: 256 }, (_, value) => {
      let crc = value;
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xEDB88320 : 0);
      return crc >>> 0;
    });
  }
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) crc = (crc >>> 8) ^ crc32Table[(crc ^ byte) & 0xFF];
  return ((crc ^ 0xFFFFFFFF) >>> 0).toString(16).padStart(8, "0");
}

function gcodeUploadPayload(gcode) {
  const bytes = new TextEncoder().encode(gcode);
  return {
    body: new Blob([bytes], { type: "text/plain" }),
    byteLength: bytes.byteLength,
    crc32: crc32(bytes),
  };
}

async function verifyUploadedFile(baseUrl, filename, expectedBytes, jobId, options = {}) {
  const attempts = options.attempts || 16;
  // Opaque responses cannot expose file size. Use a conservative, size-aware
  // settle window in addition to the serialized firmware request barriers.
  const opaqueSettleMs = options.opaqueSettleMs
    ?? Math.min(12000, 1500 + Math.ceil(expectedBytes / 100000) * 500);
  const statusUrl = new URL(`${baseUrl}/rr_upload`);
  statusUrl.searchParams.set("_", Date.now());
  const fileInfoUrl = new URL(`${baseUrl}/rr_fileinfo`);
  fileInfoUrl.searchParams.set("name", `0:/gcodes/${filename}`);
  fileInfoUrl.searchParams.set("_", Date.now());

  // GET /rr_upload is the firmware's documented last-upload result. Besides
  // returning that result, it acts as a request barrier after the POST.
  const uploadStatus = await requestDuet(statusUrl, { method: "GET" });
  if (!uploadStatus.opaque && uploadStatus.err !== undefined && Number(uploadStatus.err) !== 0) {
    throw new Error("Duet reported that the upload did not finish successfully.");
  }

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    fileInfoUrl.searchParams.set("_", `${Date.now()}-${attempt}`);
    const info = await requestDuet(fileInfoUrl, { method: "GET" });
    if (info.opaque) {
      // We cannot inspect cross-origin JSON without M586 CORS permission. The
      // POST, upload-status GET, and file-info GET are deliberately serialized,
      // then given a final SD-card settle window before M32 is dispatched.
      logLine("UPLOAD", `${jobId} verification response is opaque; waiting ${opaqueSettleMs}ms before start`);
      await wait(opaqueSettleMs);
      fileInfoUrl.searchParams.set("_", `${Date.now()}-barrier`);
      await requestDuet(fileInfoUrl, { method: "GET" });
      logLine("UPLOAD", `${jobId} opaque upload barrier completed`);
      return { confirmed: false, opaque: true };
    }

    const actualBytes = Number(info.size);
    logLine("UPLOAD", `${jobId} verify ${attempt}/${attempts}: err=${info.err} size=${Number.isFinite(actualBytes) ? actualBytes : "unknown"}/${expectedBytes}`);
    if (Number(info.err) === 0 && actualBytes === expectedBytes) {
      logLine("UPLOAD", `${jobId} upload confirmed by rr_fileinfo`);
      return { confirmed: true, opaque: false };
    }
    if (attempt < attempts) await wait(250);
  }
  throw new Error(`Upload did not verify at ${expectedBytes} bytes; the job was not started.`);
}

async function uploadGcode(baseUrl, filename, gcode, jobId) {
  const payload = gcodeUploadPayload(gcode);
  const deleteUrl = new URL(`${baseUrl}/rr_delete`);
  deleteUrl.searchParams.set("name", `0:/gcodes/${filename}`);
  const uploadUrl = new URL(`${baseUrl}/rr_upload`);
  uploadUrl.searchParams.set("name", `0:/gcodes/${filename}`);
  uploadUrl.searchParams.set("time", new Date().toISOString().slice(0, 19));
  uploadUrl.searchParams.set("crc32", payload.crc32);
  logLine("UPLOAD", `${jobId} prepared ${payload.byteLength} bytes crc32=${payload.crc32}`);

  // The filename is intentionally stable. Remove the previous job before the
  // new POST so rr_fileinfo cannot mistake an equally-sized old file for the
  // upload currently being finalized.
  try {
    const deleted = await requestDuet(deleteUrl, { method: "GET" });
    logLine("UPLOAD", `${jobId} previous fixed-name job ${deleted.opaque ? "delete dispatched" : "cleared or absent"}`);
  } catch (error) {
    logLine("UPLOAD", `${jobId} could not pre-clear old file: ${error.message || error}`);
  }

  // One recovery attempt handles a stale Firefox keep-alive connection. It
  // uses the same fixed filename and CRC, so a complete first attempt is
  // replaced with identical bytes and a partial attempt is repaired.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const startedAt = performance.now();
    try {
      logLine("UPLOAD", `${jobId} POST attempt ${attempt}/2 started`);
      const result = await requestDuet(uploadUrl, { method: "POST", body: payload.body, maxAttempts: 1 });
      const elapsed = Math.round(performance.now() - startedAt);
      logLine("UPLOAD", `${jobId} POST attempt ${attempt}/2 completed after ${elapsed}ms (${result.opaque ? "opaque" : "readable"} response)`);
      if (!result.opaque && result.err !== undefined && Number(result.err) !== 0) {
        throw new Error("Duet reported an upload error (the CRC or file write failed).");
      }
      setMachineStatus("Finalizing upload…", "is-busy");
      const verification = await verifyUploadedFile(baseUrl, filename, payload.byteLength, jobId);
      return { ...verification, byteLength: payload.byteLength, crc32: payload.crc32 };
    } catch (error) {
      logLine("UPLOAD", `${jobId} POST attempt ${attempt}/2 failed: ${error.name || "Error"}: ${error.message || error}`);
      if (attempt >= 2) {
        if (error.name === "TypeError") throw new Error("The board reset the upload connection twice. The job was not started; check the board network and try again.");
        throw error;
      }
      setMachineStatus("Recovering upload…", "is-busy");
      await wait(700);
      try {
        const recovered = await verifyUploadedFile(baseUrl, filename, payload.byteLength, jobId, { attempts: 3, opaqueSettleMs: 500 });
        if (recovered.confirmed) {
          logLine("UPLOAD", `${jobId} first POST succeeded despite its lost response`);
          return { ...recovered, byteLength: payload.byteLength, crc32: payload.crc32 };
        }
      } catch (verificationError) {
        logLine("UPLOAD", `${jobId} recovery check did not confirm the file: ${verificationError.message || verificationError}`);
      }
      logLine("UPLOAD", `${jobId} retrying the same filename and CRC after connection recovery`);
    }
  }
  throw new Error("Upload failed.");
}

async function testConnection() {
  let baseUrl;
  try { baseUrl = baseUrlFromEndpoint(); } catch (error) { showToast(error.message, "error"); return; }
  const button = $("#testButton");
  button.disabled = true;
  setMachineStatus("Checking…", "is-busy");
  try {
    const result = await connectToDuet(baseUrl);
    setMachineStatus(result.opaque ? "Request dispatched" : "Duet reachable", result.opaque ? "" : "is-connected");
    showToast(result.opaque ? "Request sent to Duet. A direct page cannot read the board's CORS response." : "Duet is reachable.");
  } catch (error) {
    setMachineStatus("Connection failed");
    showToast(error.message || "Could not reach the Duet.", "error");
  } finally { button.disabled = false; }
}

async function sendToPlotter() {
  if (!state.strokes.length) return;
  if (state.sendInProgress) {
    logLine("JOB", "ignored duplicate Draw click while a job is in progress");
    return;
  }
  let baseUrl;
  try { baseUrl = baseUrlFromEndpoint(); } catch (error) { showToast(error.message, "error"); return; }
  const filename = autoFileName();
  const gcode = generateGcode();
  // Only an unchanged gallery drawing earns a popularity print. Once edited,
  // the canvas is an independent draft and must not mutate the source record.
  const galleryDrawingForPrint = state.galleryDrawing && !state.galleryCopyDirty
    ? { ...state.galleryDrawing }
    : null;
  const jobId = filename.replace(/\.gcode$/, "");
  logLine("JOB", `${jobId} queued: ${gcode.split("\n").length} lines, ${state.strokes.length} strokes, ${Math.round(gcode.length / 1024)} KB, start=${$("#startAfterUpload").checked}`);

  state.sendInProgress = true;
  drawButton.disabled = true;
  drawButton.querySelector(".draw-button-word").textContent = "Sending…";
  setMachineStatus("Uploading job…", "is-busy");
  try {
    await connectToDuet(baseUrl);
    // rr_upload expects the raw G-code in the POST body — not multipart form data.
    const upload = await uploadGcode(baseUrl, filename, gcode, jobId);

    if ($("#startAfterUpload").checked) {
      setMachineStatus("Starting job…", "is-busy");
      // M32 launches the uploaded SD-card job. Supplying it via rr_gcode keeps
      // the file upload itself compatible with RepRapFirmware's raw POST API.
      // RRF's M32 takes the filename as a plain quoted string — a P parameter
      // makes it look for a file literally named `P"…"`.
      const runUrl = new URL(`${baseUrl}/rr_gcode`);
      runUrl.searchParams.set("gcode", `M32 "0:/gcodes/${filename}"`);
      logLine("JOB", `${jobId} dispatching M32 after upload ${upload.confirmed ? "confirmation" : "barrier"}`);
      // M32 is intentionally sent once. Retrying after a reset could restart an
      // already-running plot; the warm-up and upload barriers avoid the stale
      // connection that used to make Firefox lose this request.
      let runResult;
      try {
        runResult = await requestDuet(runUrl, { method: "GET", idempotent: false, maxAttempts: 1 });
      } catch (error) {
        logLine("JOB", `${jobId} M32 response lost: ${error.name || "Error"}: ${error.message || error}`);
        throw new Error("The board's start response was lost. Do not click Draw again until you check Duet Web Control; the job may already be running.");
      }
      if (!runResult.opaque && runResult.err && runResult.err !== 0) throw new Error("Duet could not start the uploaded job.");
      logLine("JOB", `${jobId} M32 ${runResult.opaque ? "dispatched with opaque response" : "accepted"}`);
      setMachineStatus("Job started", "is-connected");
      showToast(upload.opaque ? `${filename} uploaded; start command dispatched.` : `${filename} verified and started.`);
      void recordGalleryPrint(galleryDrawingForPrint);
    } else {
      setMachineStatus("Job uploaded", "is-connected");
      showToast(upload.opaque ? `${filename} uploaded after completion barrier.` : `${filename} verified in 0:/gcodes/.`);
    }
  } catch (error) {
    logLine("JOB", `${jobId} failed: ${error.name || "Error"}: ${error.message || error}`);
    setMachineStatus("Send failed");
    showToast(error.message || "Could not send the drawing to the Duet.", "error");
  } finally {
    state.sendInProgress = false;
    drawButton.querySelector(".draw-button-word").textContent = "🖨️ Draw it!";
    drawButton.disabled = state.strokes.length === 0;
  }
}

function downloadGcode() {
  if (!state.strokes.length) return;
  const filename = autoFileName();
  const blob = new Blob([generateGcode()], { type: "text/plain;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
  showToast(`Saved ${filename}.`);
}

/* ---------- freehand input ---------- */

function snapshot() {
  // A shallow slice is enough while strokes are only added or removed,
  // but a select drag rewrites an import's points in place, which would
  // mutate a shallow entry sharing those strokes. Once an import is on
  // the pane, snapshot deep (captureUndoState) instead.
  state.undoStack.push(state.strokes.some((stroke) => stroke.group) ? captureUndoState() : state.strokes.slice());
  if (state.undoStack.length > 50) state.undoStack.shift();
  state.redoStack = [];
}

// Undo entries are usually plain stroke arrays. Deep entries also carry
// the per-group selection-box frames, so undoing a rotate restores the
// box angle along with the strokes.
function captureUndoState() {
  const frames = {};
  for (const [group, frame] of Object.entries(state.groupFrames)) frames[group] = { ...frame };
  return { strokes: cloneStrokes(state.strokes), frames };
}

function restoreUndoState(entry) {
  if (Array.isArray(entry)) { state.strokes = entry; return; }
  state.strokes = entry.strokes;
  if (entry.frames) {
    state.groupFrames = {};
    for (const [group, frame] of Object.entries(entry.frames)) state.groupFrames[group] = { ...frame };
  }
}

function markGalleryCopyEdited() {
  if (!state.galleryDrawing || state.galleryCopyDirty) return;
  state.galleryCopyDirty = true;
  logLine("GALLERY", `working copy of ${state.galleryDrawing.id} changed; source drawing will not be updated`);
}

/* ---------- select tool: move/resize/rotate imported SVG groups ---------- */

// Each import tags its strokes with one group id, so the select tool can
// grab the whole import as one object, like an image in a doc.
function nextGroupId() {
  state.importSeq += 1;
  return `import-${Date.now().toString(36)}-${state.importSeq}`;
}

function groupBBox(strokes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const stroke of strokes) for (const point of stroke) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, minY, maxX, maxY };
}

// The live selection, pruned to strokes still on the pane (undo/redo and
// loads replace state.strokes, which would leave stale references).
function selectionStrokes() {
  state.selection = state.selection.filter((stroke) => state.strokes.includes(stroke));
  return state.selection;
}

function clearSelection() {
  state.selection = [];
  state.selectDrag = null;
}

function selectStrokes(strokes) {
  state.selection = strokes.filter((stroke) => state.strokes.includes(stroke));
  state.selectDrag = null;
  render();
}

function groupOf(stroke) {
  return stroke.group ? state.strokes.filter((other) => other.group === stroke.group) : [stroke];
}

// Undo needs a deep copy here: a move/resize rewrites the selected
// strokes' points in place, so a shallow slice would be mutated along
// with the live strokes. The entry also carries the per-group
// selection-box frames (captureUndoState), so undoing a rotate restores
// the box angle too.
function snapshotDeep() {
  state.undoStack.push(captureUndoState());
  if (state.undoStack.length > 50) state.undoStack.shift();
  state.redoStack = [];
}

function distanceToStroke(point, stroke) {
  let best = Infinity;
  for (let i = 0; i < stroke.length; i++) {
    const a = stroke[i];
    const b = stroke[i + 1] || a;
    const dx = b.x - a.x, dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lenSq)) : 0;
    const dist = Math.hypot(point.x - (a.x + dx * t), point.y - (a.y + dy * t));
    if (dist < best) best = dist;
  }
  return best;
}

// Selection grabs imported SVG paths: freehand strokes and shapes are
// not objects to move around. Ungrouped strokes on top are skipped, so
// clicking through a scribble onto an import still selects the group
// underneath.
function selectableStrokeAt(point) {
  const threshold = 0.015;
  for (let i = state.strokes.length - 1; i >= 0; i--) {
    const stroke = state.strokes[i];
    if (!stroke.group || !stroke.group.startsWith("import-")) continue;
    if (distanceToStroke(point, stroke) <= threshold) return stroke;
  }
  return null;
}

// The selection's rotation, in radians: the live angle while a drag is
// in progress, otherwise the angle stored for the selected group
// (0 when the group was never rotated).
function selectionAngle() {
  const drag = state.selectDrag;
  if (drag && drag.frame) return drag.frame.angle;
  const strokes = selectionStrokes();
  const group = strokes.length ? strokes[0].group : null;
  const frame = group ? state.groupFrames[group] : null;
  return frame ? frame.angle : 0;
}

// The selection box in the group's own frame, PowerPoint-style: the
// frame stored for the group (its angle, centre, and size in mm),
// projected to screen pixels. A group with no frame is unrotated and
// its box is the axis-aligned bounds of its strokes. While a drag is
// in progress the drag's live frame is used, so the box turns, moves,
// and grows with the group as it is dragged. The frame is stored
// explicitly (rather than derived from the points) because a move
// after a rotation leaves the points alone unable to say where the
// box's centre went.
function selectionGeometry() {
  const strokes = selectionStrokes();
  if (!strokes.length) return null;
  const { width, height } = dimensions();
  const box = groupBBox(strokes);
  if (!box) return null;
  const drag = state.selectDrag;
  let frame = drag && drag.frame ? drag.frame : null;
  if (!frame) {
    const group = strokes[0].group;
    frame = group ? state.groupFrames[group] : null;
  }
  let cxMm, cyMm, wMm, hMm, angle;
  if (frame) {
    ({ cxMm, cyMm, wMm, hMm, angle } = frame);
  } else {
    cxMm = ((box.minX + box.maxX) / 2) * width;
    cyMm = ((box.minY + box.maxY) / 2) * height;
    wMm = (box.maxX - box.minX) * width;
    hMm = (box.maxY - box.minY) * height;
    angle = 0;
  }
  const cos = Math.cos(angle), sin = Math.sin(angle);
  // Local (u, v) in mm relative to the centre -> screen pixels. The
  // canvas is square and strokes render at normalized coordinates, so
  // the projection is a plain scale by the canvas size.
  const toScreen = (u, v) => ({
    x: (cxMm + u * cos - v * sin) / width * state.canvasSize,
    y: (cyMm + u * sin + v * cos) / height * state.canvasSize,
  });
  const hw = wMm / 2, hh = hMm / 2;
  const handles = [
    { id: "nw", ...toScreen(-hw, -hh) },
    { id: "n", ...toScreen(0, -hh) },
    { id: "ne", ...toScreen(hw, -hh) },
    { id: "e", ...toScreen(hw, 0) },
    { id: "se", ...toScreen(hw, hh) },
    { id: "s", ...toScreen(0, hh) },
    { id: "sw", ...toScreen(-hw, hh) },
    { id: "w", ...toScreen(-hw, 0) },
  ];
  const corners = [handles[0], handles[2], handles[4], handles[6]];
  const topY = Math.min(...corners.map((c) => c.y));
  const bottomY = Math.max(...corners.map((c) => c.y));
  // The handle sits 24 px beyond the top edge in the box's own frame,
  // flipping below the box when there is no room above it on the bed.
  const above = topY >= 32;
  // 24 screen px along the box's local up-axis, in mm.
  const offMm = 24 * height / Math.max(1, state.canvasSize);
  const edge = above ? handles[1] : handles[5];
  const rot = above ? toScreen(0, -hh - offMm) : toScreen(0, hh + offMm);
  return {
    box, angle, cxMm, cyMm, wMm, hMm,
    centre: toScreen(0, 0),
    handles, corners,
    rotation: { id: "rotate", x: rot.x, y: rot.y, edgeX: edge.x, edgeY: edge.y },
  };
}

// Selection handles in canvas pixels: corners scale both axes, edges one.
// Their positions follow the rotated box, so a rotated group keeps its
// handles on its own corners and edges.
function selectionHandles() {
  const geom = selectionGeometry();
  return geom ? geom.handles : [];
}

// Rotation handle, PowerPoint-style: a circle beyond the top edge of the
// selection (in the box's own frame), joined to it by a short line.
// Dragging it rotates the group about the centre of its bounding box.
function rotationHandle() {
  const geom = selectionGeometry();
  return geom ? geom.rotation : null;
}

function handleAt(screenPoint) {
  const rot = rotationHandle();
  if (rot && Math.abs(screenPoint.x - rot.x) <= 9 && Math.abs(screenPoint.y - rot.y) <= 9) return "rotate";
  for (const handle of selectionHandles()) {
    if (Math.abs(screenPoint.x - handle.x) <= 8 && Math.abs(screenPoint.y - handle.y) <= 8) return handle.id;
  }
  return null;
}

// Resize cursors follow the handle's outward direction on screen, so a
// rotated handle still points the way it resizes.
function handleCursor(handle) {
  if (handle === "rotate") return "grab";
  const geom = selectionGeometry();
  if (!geom) return "move";
  const pos = geom.handles.find((h) => h.id === handle);
  if (!pos) return "move";
  const deg = (Math.atan2(pos.y - geom.centre.y, pos.x - geom.centre.x) * 180 / Math.PI + 360) % 180;
  if (deg < 22.5 || deg >= 157.5) return "ew-resize";
  if (deg < 67.5) return "nwse-resize";
  if (deg < 112.5) return "ns-resize";
  return "nesw-resize";
}

// Start a move (handle null), resize, or rotate drag. The drag replays
// from the strokes as they were when the drag started, so every
// pointermove is an exact transform of the original, not an accumulation
// of deltas.
function beginSelectDrag(point, handle) {
  const strokes = selectionStrokes();
  const geom = selectionGeometry();
  if (!geom) return false;
  const box = geom.box;
  // The undo snapshot is taken lazily on the first updateSelectDrag,
  // so a plain click that only selects does not push an undo entry or
  // clear the redo stack.
  const { width, height } = dimensions();
  const group = strokes[0].group;
  // The drag carries its own live copy of the group's box frame, so
  // the box turns, moves, and grows with the group while it is
  // dragged; endSelectDrag stores it back. A group with no frame is
  // unrotated, so a rotate or resize drag starts from its
  // axis-aligned bounds; a move needs no frame at all, since the
  // bounds follow the points.
  let frame = group ? state.groupFrames[group] : null;
  if (!frame && handle) frame = { angle: 0, cxMm: geom.cxMm, cyMm: geom.cyMm, wMm: geom.wMm, hMm: geom.hMm };
  // Rotation pivots on the centre of the bounding box, in mm so the
  // angle is true on screen even when the bed isn't square.
  const pivot = handle === "rotate"
    ? { x: geom.cxMm, y: geom.cyMm }
    : null;
  state.selectDrag = {
    snapshotTaken: false,
    handle,
    startPoint: point,
    box,
    angle: frame ? frame.angle : 0,
    baseAngle: frame ? frame.angle : 0,
    frame: frame ? { ...frame } : null,
    frameStart: frame ? { ...frame } : null,
    // Anchor is the corner/edge opposite the grabbed handle, in the
    // box's own frame (local mm relative to the centre); a move has no
    // anchor, and a rotation pivots on the centre instead. Resizing
    // scales along the box's own axes, so a rotated group keeps its
    // rotation while it grows.
    anchorLocal: handle && handle !== "rotate" ? resizeAnchorLocal(geom, handle) : null,
    pivot,
    startAngle: pivot ? Math.atan2(point.y * height - pivot.y, point.x * width - pivot.x) : 0,
    orig: strokes.map((stroke) => stroke.map((p) => ({ x: p.x, y: p.y }))),
  };
  return true;
}

// Opposite corner/edge of the grabbed handle, in local mm relative to
// the box centre: the anchor a resize scales about.
function resizeAnchorLocal(geom, handle) {
  const hw = geom.wMm / 2, hh = geom.hMm / 2;
  const ax = handle.includes("w") ? hw : handle.includes("e") ? -hw : 0;
  const ay = handle.includes("n") ? hh : handle.includes("s") ? -hh : 0;
  return { x: ax, y: ay };
}

function updateSelectDrag(point, shift = false) {
  const drag = state.selectDrag;
  if (!drag) return;
  if (!drag.snapshotTaken) { snapshotDeep(); drag.snapshotTaken = true; }
  const strokes = selectionStrokes();
  const { width, height } = dimensions();
  if (drag.handle === "rotate") {
    // Rotate about the pivot, replayed from the drag-start points.
    // Shift snaps the rotation to the nearest 15 degrees. The live
    // angle is kept on the drag so the selection box turns with the
    // group while it is dragged; endSelectDrag stores it per group.
    let delta = Math.atan2(point.y * height - drag.pivot.y, point.x * width - drag.pivot.x) - drag.startAngle;
    delta = Math.atan2(Math.sin(delta), Math.cos(delta));
    if (shift) {
      const step = Math.PI / 12;
      delta = Math.round(delta / step) * step;
    }
    drag.angle = drag.baseAngle + delta;
    if (drag.frame) drag.frame.angle = drag.angle;
    const cos = Math.cos(delta), sin = Math.sin(delta);
    strokes.forEach((stroke, index) => {
      const orig = drag.orig[index];
      for (let i = 0; i < stroke.length; i++) {
        const ox = orig[i].x * width - drag.pivot.x, oy = orig[i].y * height - drag.pivot.y;
        stroke[i].x = (drag.pivot.x + ox * cos - oy * sin) / width;
        stroke[i].y = (drag.pivot.y + ox * sin + oy * cos) / height;
      }
    });
    return;
  }
  let dx = 0, dy = 0, sx = 1, sy = 1;
  if (!drag.handle) {
    // Move: the group may hang off the bed, as long as part of it stays
    // on — at least 10% of its own width/height (and at least ~1% of the
    // bed, so a hairline still counts as on the page).
    const minOverlapX = Math.max(0.1 * (drag.box.maxX - drag.box.minX), 0.01);
    const minOverlapY = Math.max(0.1 * (drag.box.maxY - drag.box.minY), 0.01);
    dx = Math.max(minOverlapX - drag.box.maxX, Math.min(1 - minOverlapX - drag.box.minX, point.x - drag.startPoint.x));
    dy = Math.max(minOverlapY - drag.box.maxY, Math.min(1 - minOverlapY - drag.box.minY, point.y - drag.startPoint.y));
    // The live frame follows the move, so the box tracks the group.
    if (drag.frame) {
      drag.frame.cxMm = drag.frameStart.cxMm + dx * width;
      drag.frame.cyMm = drag.frameStart.cyMm + dy * height;
    }
  } else {
    // Resize about the anchor, in the box's own frame: the pointer is
    // brought into local mm (relative to the centre, un-rotated), the
    // scale is worked out there, and each point is scaled about the
    // anchor in that frame and rotated back. Corners scale uniformly
    // (the axis that moved most wins); edges stretch one axis only.
    // The scale never flips or vanishes (0.05–10x), and the group may
    // grow off the bed as long as a strip of it stays on — if the
    // candidate scale would push it fully off, back off toward no change.
    const cos = Math.cos(drag.frameStart.angle), sin = Math.sin(drag.frameStart.angle);
    const toLocal = (px, py) => {
      const dx = px - drag.frameStart.cxMm, dy = py - drag.frameStart.cyMm;
      return { x: dx * cos + dy * sin, y: -dx * sin + dy * cos };
    };
    const anchor = drag.anchorLocal;
    const pointer = toLocal(point.x * width, point.y * height);
    const axisScale = (pointerValue, anchorValue, low, high) => {
      if (anchorValue === low) return (pointerValue - anchorValue) / (high - anchorValue);
      if (anchorValue === high) return (anchorValue - pointerValue) / (anchorValue - low);
      return 1;
    };
    const rawSx = axisScale(pointer.x, anchor.x, -drag.frameStart.wMm / 2, drag.frameStart.wMm / 2);
    const rawSy = axisScale(pointer.y, anchor.y, -drag.frameStart.hMm / 2, drag.frameStart.hMm / 2);
    const limitScale = (s) => Math.max(0.05, Math.min(10, s));
    if (drag.handle.length === 2) {
      const s = Math.abs(rawSx - 1) >= Math.abs(rawSy - 1) ? rawSx : rawSy;
      sx = limitScale(s);
      sy = limitScale(s);
    } else if (drag.handle === "e" || drag.handle === "w") {
      sx = limitScale(rawSx);
    } else {
      sy = limitScale(rawSy);
    }
    // The scaled box's corners, back in world mm, for the on-bed check.
    const scaledCorners = (testSx, testSy) => {
      const corners = [];
      for (const [cu, cv] of [[-drag.frameStart.wMm / 2, -drag.frameStart.hMm / 2], [drag.frameStart.wMm / 2, -drag.frameStart.hMm / 2], [drag.frameStart.wMm / 2, drag.frameStart.hMm / 2], [-drag.frameStart.wMm / 2, drag.frameStart.hMm / 2]]) {
        const su = anchor.x + (cu - anchor.x) * testSx;
        const sv = anchor.y + (cv - anchor.y) * testSy;
        corners.push({
          x: (drag.frameStart.cxMm + su * cos - sv * sin) / width,
          y: (drag.frameStart.cyMm + su * sin + sv * cos) / height,
        });
      }
      return corners;
    };
    const staysOnBed = (corners) => {
      const minX = Math.min(...corners.map((c) => c.x)), maxX = Math.max(...corners.map((c) => c.x));
      const minY = Math.min(...corners.map((c) => c.y)), maxY = Math.max(...corners.map((c) => c.y));
      return Math.min(maxX, 1) - Math.max(minX, 0) >= 0.05
        && Math.min(maxY, 1) - Math.max(minY, 0) >= 0.05;
    };
    if (!staysOnBed(scaledCorners(sx, sy)) && staysOnBed(scaledCorners(1, 1))) {
      let lo = 0, hi = 1; // t: 0 = candidate scale, 1 = no change (passes)
      for (let i = 0; i < 12; i++) {
        const mid = (lo + hi) / 2;
        if (staysOnBed(scaledCorners(1 + (sx - 1) * mid, 1 + (sy - 1) * mid))) hi = mid; else lo = mid;
      }
      sx = 1 + (sx - 1) * hi;
      sy = 1 + (sy - 1) * hi;
    }
    // The live frame follows the resize: the box grows about the
    // anchor in its own frame, so its centre shifts with it.
    if (drag.frame) {
      const f = drag.frameStart;
      const lu = anchor.x * (1 - sx);
      const lv = anchor.y * (1 - sy);
      drag.frame.wMm = f.wMm * sx;
      drag.frame.hMm = f.hMm * sy;
      drag.frame.cxMm = f.cxMm + lu * cos - lv * sin;
      drag.frame.cyMm = f.cyMm + lu * sin + lv * cos;
    }
  }
  strokes.forEach((stroke, index) => {
    const orig = drag.orig[index];
    for (let i = 0; i < stroke.length; i++) {
      const ox = orig[i].x * width, oy = orig[i].y * height;
      let nx, ny;
      if (!drag.handle) {
        // Move: translate in world mm.
        nx = ox + dx * width;
        ny = oy + dy * height;
      } else {
        // Resize: scale about the anchor in the box's own frame.
        const f = drag.frameStart;
        const cos = Math.cos(f.angle), sin = Math.sin(f.angle);
        const lx = (ox - f.cxMm) * cos + (oy - f.cyMm) * sin;
        const ly = -(ox - f.cxMm) * sin + (oy - f.cyMm) * cos;
        const su = drag.anchorLocal.x + (lx - drag.anchorLocal.x) * sx;
        const sv = drag.anchorLocal.y + (ly - drag.anchorLocal.y) * sy;
        nx = f.cxMm + su * cos - sv * sin;
        ny = f.cyMm + su * sin + sv * cos;
      }
      // No clamp to [0,1]: points may sit off the bed, and only the
      // on-bed part plots (generateGcode clips). The move/resize clamps
      // above are what keep part of the group on the page.
      stroke[i].x = nx / width;
      stroke[i].y = ny / height;
    }
  });
}

function endSelectDrag() {
  const drag = state.selectDrag;
  // A finished drag stores the group's box frame back, so the box
  // keeps the group's new angle, position, and size when it is
  // selected again later (and undo, which restores the pre-drag
  // snapshot, restores the old frame with it).
  if (drag && drag.frame) {
    const strokes = selectionStrokes();
    const group = strokes.length ? strokes[0].group : null;
    if (group) {
      const angle = Math.atan2(Math.sin(drag.frame.angle), Math.cos(drag.frame.angle));
      state.groupFrames[group] = { ...drag.frame, angle };
    }
  }
  state.selectDrag = null;
  render();
  updateUi();
}

function deleteSelection() {
  const strokes = selectionStrokes();
  if (!strokes.length) return;
  snapshotDeep();
  markGalleryCopyEdited();
  state.strokes = state.strokes.filter((stroke) => !strokes.includes(stroke));
  clearSelection();
  render();
  updateUi();
}

// Arrow keys nudge the selection, PowerPoint-style: 0.2 mm, or 2 mm
// with Shift. The move is clamped like a drag so the group can't be
// nudged entirely off the bed.
function nudgeSelection(dxMm, dyMm) {
  const strokes = selectionStrokes();
  const box = groupBBox(strokes);
  if (!box) return;
  const { width, height } = dimensions();
  const minOverlapX = Math.max(0.1 * (box.maxX - box.minX), 0.01);
  const minOverlapY = Math.max(0.1 * (box.maxY - box.minY), 0.01);
  const dx = Math.max(minOverlapX - box.maxX, Math.min(1 - minOverlapX - box.minX, dxMm / width));
  const dy = Math.max(minOverlapY - box.maxY, Math.min(1 - minOverlapY - box.minY, dyMm / height));
  if (!dx && !dy) return;
  snapshotDeep();
  markGalleryCopyEdited();
  for (const stroke of strokes) for (const point of stroke) { point.x += dx; point.y += dy; }
  // The live frame follows the move, so the box tracks the group — a
  // nudge used to move the drawing out of its own selection box,
  // because the frame centre never moved with the strokes.
  const movedGroups = new Set(strokes.map((s) => s.group).filter(Boolean));
  for (const group of movedGroups) {
    const frame = state.groupFrames[group];
    if (frame) { frame.cxMm += dx * width; frame.cyMm += dy * height; }
  }
  render();
  updateUi();
}


function addPoint(event) {
  const point = normalizedEventPoint(event);
  const last = state.activeStroke[state.activeStroke.length - 1];
  if (!last || distance(last, point) > 0.0014) state.activeStroke.push(point);
}

function shapeStroke(tool, start, end) {
  let points;
  if (tool === "line") {
    points = [start, end];
  } else if (tool === "rectangle") {
    points = [
      start,
      { x: end.x, y: start.y },
      end,
      { x: start.x, y: end.y },
      start,
    ];
  } else {
    const centerX = (start.x + end.x) / 2;
    const centerY = (start.y + end.y) / 2;
    const radiusX = Math.abs(end.x - start.x) / 2;
    const radiusY = Math.abs(end.y - start.y) / 2;
    points = Array.from({ length: 65 }, (_, index) => {
      const angle = index / 64 * Math.PI * 2;
      return { x: centerX + Math.cos(angle) * radiusX, y: centerY + Math.sin(angle) * radiusY };
    });
  }
  points.shape = true;
  return points;
}

function eraseStrokeAt(stroke, center) {
  if (!stroke.length) return null;
  const sampleSpacing = ERASER_RADIUS / 3;
  const samples = [stroke[0]];
  for (let index = 1; index < stroke.length; index += 1) {
    const start = stroke[index - 1];
    const end = stroke[index];
    const steps = Math.max(1, Math.ceil(distance(start, end) / sampleSpacing));
    for (let step = 1; step <= steps; step += 1) {
      const amount = step / steps;
      samples.push({
        x: start.x + (end.x - start.x) * amount,
        y: start.y + (end.y - start.y) * amount,
      });
    }
  }

  let touched = false;
  let currentPiece = [];
  const pieces = [];
  for (const point of samples) {
    if (distance(point, center) <= ERASER_RADIUS) {
      touched = true;
      if (currentPiece.length) pieces.push(currentPiece);
      currentPiece = [];
    } else {
      currentPiece.push(point);
    }
  }
  if (currentPiece.length) pieces.push(currentPiece);
  if (!touched) return null;
  for (const piece of pieces) {
    if (stroke.shape) piece.shape = true;
    if (stroke.squiggle) piece.squiggle = true;
    // Fragments of an import stay in its group, so the select tool
    // still grabs what is left of the import as one object.
    if (stroke.group) piece.group = stroke.group;
    if (stroke.splitIds) piece.splitIds = [...stroke.splitIds];
  }
  // The erased gap between fragments stays empty; tag them so the
  // relationship survives undo and saves.
  return tagSplitPieces(pieces, "erase");
}

function eraseAt(point) {
  const nextStrokes = [];
  let changed = false;
  for (const stroke of state.strokes) {
    const pieces = eraseStrokeAt(stroke, point);
    if (pieces === null) nextStrokes.push(stroke);
    else {
      changed = true;
      nextStrokes.push(...pieces);
    }
  }
  if (!changed) return false;
  state.strokes = nextStrokes;
  state.eraserChanged = true;
  markGalleryCopyEdited();
  return true;
}

function eraseTo(point) {
  const start = state.eraserLastPoint || point;
  const steps = Math.max(1, Math.ceil(distance(start, point) / (ERASER_RADIUS / 2)));
  let changed = false;
  for (let step = 1; step <= steps; step += 1) {
    const amount = step / steps;
    changed = eraseAt({
      x: start.x + (point.x - start.x) * amount,
      y: start.y + (point.y - start.y) * amount,
    }) || changed;
  }
  state.eraserLastPoint = point;
  if (changed) {
    render();
    updateUi();
  }
}

function finishErasing(event) {
  if (!state.eraserStartStrokes) return;
  if (event && event.type !== "pointercancel") eraseTo(normalizedEventPoint(event));
  if (event && canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  if (state.eraserChanged) {
    state.undoStack.push(state.eraserStartStrokes);
    if (state.undoStack.length > 50) state.undoStack.shift();
    state.redoStack = [];
  }
  state.eraserStartStrokes = null;
  state.eraserLastPoint = null;
  state.eraserChanged = false;
  updateUi();
}

/* ---------- fill (diagonal hatch) ---------- */

// Strokes rasterized as region boundaries. Drawn thicker than on screen so
// anti-aliased diagonals can't leak the flood fill.
function fillCoverageMask() {
  const size = FILL_RASTER;
  const raster = document.createElement("canvas");
  raster.width = size;
  raster.height = size;
  const rasterCtx = raster.getContext("2d", { willReadFrequently: true });
  for (const stroke of state.strokes) drawStrokeOn(rasterCtx, size, stroke, 4);
  const { data } = rasterCtx.getImageData(0, 0, size, size);
  const covered = new Uint8Array(size * size);
  for (let index = 0; index < covered.length; index += 1) {
    covered[index] = data[index * 4 + 3] > 32 ? 1 : 0;
  }
  return covered;
}

// 4-connected flood fill from the tapped pixel; returns the region mask, or
// null when the tap landed on a stroke.
function floodRegion(covered, startX, startY) {
  const size = FILL_RASTER;
  const start = startY * size + startX;
  if (covered[start]) return null;
  const inside = new Uint8Array(size * size);
  const stack = [start];
  inside[start] = 1;
  while (stack.length) {
    const index = stack.pop();
    const x = index % size;
    const neighbors = [x > 0 ? index - 1 : -1, x < size - 1 ? index + 1 : -1, index - size, index + size];
    for (const neighbor of neighbors) {
      if (neighbor >= 0 && neighbor < inside.length && !inside[neighbor] && !covered[neighbor]) {
        inside[neighbor] = 1;
        stack.push(neighbor);
      }
    }
  }
  return inside;
}

// 45° hatch lines clipped to the region, one stroke per run. Every other
// stroke is reversed so the pen travels less between neighboring lines.
function hatchStrokes(inside) {
  const size = FILL_RASTER;
  const step = Math.round(FILL_SPACING * Math.SQRT2); // diagonal offset for perpendicular FILL_SPACING
  const strokes = [];
  for (let offset = -(size - 1); offset < size; offset += step) {
    // Walk the diagonal x - y = offset from top to bottom.
    const yStart = Math.max(0, -offset);
    const yEnd = Math.min(size - 1, size - 1 - offset);
    let runStart = -1;
    for (let y = yStart; y <= yEnd; y += 1) {
      const inRegion = inside[y * size + y + offset];
      if (inRegion && runStart < 0) runStart = y;
      if (runStart >= 0 && (!inRegion || y === yEnd)) {
        const runEnd = inRegion ? y : y - 1;
        if (runEnd - runStart >= 2) {
          const ends = [runStart, runEnd].map((runY) => ({
            x: (runY + offset + 0.5) / size,
            y: (runY + 0.5) / size,
          }));
          strokes.push(strokes.length % 2 ? ends.reverse() : ends);
        }
        runStart = -1;
      }
    }
  }
  return strokes;
}

// Imported SVG fills hatch through fill-path.js: solid areas get the
// connected diagonal hatch (wall-hugging connectors, sub-pixel run
// endpoints), narrow traced ribbons thin to a centerline. Same spacing
// as the canvas fill tool, so an imported fill looks like a filled one.
function svgFillStrokes(inside, outlines, alpha, boundary) {
  return PlotterFill.svgFillStrokes(inside, FILL_RASTER, FILL_SPACING, FILL_EDGE_GAP, FILL_CONNECT_MAX, outlines, alpha, boundary);
}

function fillAt(point) {
  const size = FILL_RASTER;
  const x = Math.min(size - 1, Math.floor(point.x * size));
  const y = Math.min(size - 1, Math.floor(point.y * size));
  const inside = floodRegion(fillCoverageMask(), x, y);
  const hatch = inside ? hatchStrokes(inside) : [];
  if (!hatch.length) {
    showToast("Tap an open area to fill it.", "error");
    return;
  }
  snapshot();
  markGalleryCopyEdited();
  state.strokes = state.strokes.concat(hatch);
  render();
  updateUi();
  logLine("DRAW", `fill added ${hatch.length} hatch lines`);
}

function setDrawingTool(tool) {
  if (!["select", "pencil", "line", "rectangle", "ellipse", "fill", "eraser"].includes(tool)) return;
  state.drawingTool = tool;
  const hadSelection = state.selection.length > 0;
  clearSelection();
  canvas.style.cursor = "";
  plottingBed.classList.toggle("using-eraser", tool === "eraser");
  for (const button of $$('[data-drawing-tool]')) {
    const active = button.dataset.drawingTool === tool;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  if (hadSelection) render();
  logLine("DRAW", `tool=${tool}`);
}

canvas.addEventListener("pointerdown", (event) => {
  if (state.sourceImage) return;
  if (event.button !== undefined && event.button !== 0) return;
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  const point = normalizedEventPoint(event);
  if (state.drawingTool === "select") {
    const bounds = canvas.getBoundingClientRect();
    const screenPoint = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    const handle = handleAt(screenPoint);
    if (handle) {
      markGalleryCopyEdited();
      if (beginSelectDrag(point, handle)) { canvas.style.cursor = handleCursor(handle); render(); }
      return;
    }
    const hit = selectableStrokeAt(point);
    if (hit) {
      if (!selectionStrokes().includes(hit)) selectStrokes(groupOf(hit));
      markGalleryCopyEdited();
      if (beginSelectDrag(point, null)) { canvas.style.cursor = "move"; render(); }
      return;
    }
    clearSelection();
    render();
    return;
  }
  if (state.drawingTool === "eraser") {
    state.eraserStartStrokes = state.strokes.some((stroke) => stroke.group) ? captureUndoState() : state.strokes;
    state.eraserLastPoint = point;
    state.eraserChanged = false;
    if (eraseAt(point)) {
      render();
      updateUi();
    }
    return;
  }
  if (state.drawingTool === "fill") {
    fillAt(point);
    return;
  }
  state.shapeStart = point;
  state.activeStroke = state.drawingTool === "pencil" ? [point] : shapeStroke(state.drawingTool, point, point);
  updateUi();
  render();
});

canvas.addEventListener("pointermove", (event) => {
  if (state.selectDrag) {
    event.preventDefault();
    updateSelectDrag(normalizedEventPoint(event), event.shiftKey);
    render();
    return;
  }
  // Select tool: hover cursor shows what a click would do.
  if (state.drawingTool === "select" && !state.activeStroke) {
    const bounds = canvas.getBoundingClientRect();
    const handle = handleAt({ x: event.clientX - bounds.left, y: event.clientY - bounds.top });
    canvas.style.cursor = handle ? handleCursor(handle) : selectableStrokeAt(normalizedEventPoint(event)) ? "move" : "";
    return;
  }
  if (state.eraserStartStrokes) {
    event.preventDefault();
    const coalesced = event.getCoalescedEvents ? event.getCoalescedEvents() : [];
    for (const pointEvent of coalesced.length ? coalesced : [event]) eraseTo(normalizedEventPoint(pointEvent));
    return;
  }
  if (!state.activeStroke) return;
  event.preventDefault();
  if (state.drawingTool === "pencil") {
    const coalesced = event.getCoalescedEvents ? event.getCoalescedEvents() : [];
    for (const pointEvent of coalesced.length ? coalesced : [event]) addPoint(pointEvent);
  } else {
    state.activeStroke = shapeStroke(state.drawingTool, state.shapeStart, normalizedEventPoint(event));
  }
  render();
});

function finishStroke(event) {
  if (state.selectDrag) {
    if (event && canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    endSelectDrag();
    return;
  }
  if (state.eraserStartStrokes) {
    finishErasing(event);
    return;
  }
  if (!state.activeStroke) return;
  if (event && canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  snapshot();
  markGalleryCopyEdited();
  state.strokes = state.strokes.concat([state.activeStroke]);
  state.activeStroke = null;
  state.shapeStart = null;
  render();
  updateUi();
}

canvas.addEventListener("pointerup", finishStroke);
canvas.addEventListener("pointercancel", finishStroke);

for (const button of $$('[data-drawing-tool]')) {
  button.addEventListener("click", () => setDrawingTool(button.dataset.drawingTool));
}

function undo() {
  if (!state.undoStack.length) return;
  markGalleryCopyEdited();
  clearSelection();
  state.redoStack.push(captureUndoState());
  restoreUndoState(state.undoStack.pop());
  render();
  updateUi();
}

function redo() {
  if (!state.redoStack.length) return;
  markGalleryCopyEdited();
  clearSelection();
  state.undoStack.push(captureUndoState());
  restoreUndoState(state.redoStack.pop());
  render();
  updateUi();
}

function clearDrawing() {
  if (!state.strokes.length) return;
  snapshot();
  markGalleryCopyEdited();
  clearSelection();
  state.strokes = [];
  setSquiggleSource(null);
  render();
  updateUi();
}

/* ---------- squiggle (after mitxela's plotterfun squiggle.js) ---------- */

function squiggleParams() {
  const limits = state.squigglePreset === "selfie" ? {
    lines: Number($("#sqLines").max) || SELFIE_SQUIGGLE_LIMITS.lines,
    amp: Number($("#sqAmp").max) || SELFIE_SQUIGGLE_LIMITS.amp,
  } : DEFAULT_SQUIGGLE_LIMITS;
  return {
    lineCount: Math.min(safeNumber($("#sqLines").value, 40, 1), limits.lines),
    frequency: safeNumber($("#sqFreq").value, 60, 1),
    amplitude: Math.min(safeNumber($("#sqAmp").value, 1.5, 0.1), limits.amp),
    brightness: Number($("#sqBright").value) || 0,
    contrast: Number($("#sqContrast").value) || 0,
    modulation: $("#sqMod").value,
    sizePercent: Math.min(safeNumber($("#sqSize").value, 100, 25), 100),
  };
}

// Brightness/contrast-adjusted darkness (0 = white, 255 = black) per pixel.
function pixelProcessor(image, brightness, contrast) {
  const { data, width } = image;
  const contrastFactor = (259 * (contrast + 255)) / (255 * (259 - contrast));
  return (x, y) => {
    const i = 4 * (Math.floor(x) + Math.floor(y) * width);
    const adjust = (value) => contrastFactor * (value - 128) + 128 + brightness;
    const b = 0.2125 * adjust(data[i]) + 0.7154 * adjust(data[i + 1]) + 0.0721 * adjust(data[i + 2]);
    return Math.max(255 - Math.max(b, 0), 0);
  };
}

// Vertical scanlines drawn as pure sine waves whose local frequency (FM)
// and/or amplitude (AM) follow image darkness. The y step adapts so every
// sine cycle gets at least 8 samples — a fixed step aliases at high
// frequency, which shows up as interference-looking noise, not clean waves.
function squiggleStrokes(image) {
  const { lineCount, frequency, amplitude, brightness, contrast, modulation, sizePercent } = squiggleParams();
  const getPixel = pixelProcessor(image, brightness, contrast);
  const { width, height } = image;
  // Narrow sources (portrait selfies) keep full height and sit centered
  // horizontally; the size slider shrinks the whole plot about the center.
  // Line count, wavelength, and amplitude all track the plotted extent so
  // stroke spacing and wave shape on paper match a full-size full-frame plot.
  const scale = sizePercent / 100;
  const aspect = Math.min(1, width / height);
  const xSpan = aspect * scale;
  const xOffset = (1 - xSpan) / 2;
  const yOffset = (1 - scale) / 2;
  const lineTotal = Math.max(1, Math.round(lineCount * xSpan));
  const spacing = width / lineTotal;
  // The frequency slider counts full sine cycles down a full page at black.
  const omegaMax = (2 * Math.PI * frequency * scale) / height; // rad per px
  const maxPhaseStep = Math.PI / 4;
  const strokes = [];

  // Transparent pixels (removed background) break a scanline into segments
  // so the pen lifts over them instead of drawing a flat line through.
  const alphaAt = (x, y) => image.data[4 * (Math.floor(x) + Math.floor(y) * width) + 3];

  for (let lineIndex = 0; lineIndex < lineTotal; lineIndex += 1) {
    const x = spacing * (lineIndex + 0.5);
    let phase = 0;
    let y = 0;
    let line = [];
    const flushLine = () => {
      if (line.length > 1) {
        line.squiggle = true;
        strokes.push(line);
      }
      line = [];
    };
    while (true) {
      const sampleY = Math.min(y, height - 1);
      const blank = alphaAt(x, sampleY) < 128;
      const z = blank ? 0 : getPixel(x, sampleY);
      if (blank) {
        flushLine();
      } else {
        const zAmp = modulation === "FM" ? 255 : z;
        const r = amplitude * zAmp / lineCount / scale;
        line.push({
          x: xOffset + xSpan * Math.max(0, Math.min(1, (x + Math.sin(phase) * r) / width)),
          y: yOffset + scale * (y / height),
        });
      }
      if (y >= height) break;
      const zFreq = modulation === "AM" ? 255 : z;
      const omega = omegaMax * zFreq / 255;
      const step = omega > 0 ? Math.min(3, Math.max(0.25, maxPhaseStep / omega)) : 3;
      y = Math.min(y + step, height);
      phase += omega * step;
    }
    flushLine();
  }
  return strokes;
}

function setSquiggleSource(image) {
  state.sourceImage = image;
  squigglePanel.classList.toggle("hidden", !image);
  $("#retakeButton").classList.toggle("hidden", !(image && state.squigglePreset === "selfie"));
}

function regenerateSquiggle() {
  if (!state.sourceImage) return;
  clearSelection();
  state.strokes = squiggleStrokes(state.sourceImage);
  state.undoStack = [];
  state.redoStack = [];
  state.activeStroke = null;
  render();
  updateUi();
}

// Emoji are pure black-on-white; camera shots are soft and mid-gray, so the
// selfie preset trades in extra contrast and finer lines. The selfie factory
// values can be overridden from the admin panel (stored in localStorage).
const SQUIGGLE_PRESETS = {
  premade: { lines: 40, freq: 60, amp: 1.5, bright: 0, contrast: 0, mod: "both", size: 100 },
  selfie: { lines: 45, freq: 90, amp: 1.5, bright: 0, contrast: 40, mod: "AM", size: 100 },
};

const SELFIE_PRESET_KEY = "selfiePreset";

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function getSelfiePreset() {
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem(SELFIE_PRESET_KEY)) || {}; } catch { /* corrupted store */ }
  const factory = SQUIGGLE_PRESETS.selfie;
  const maxLines = clampNumber(stored.maxLines, 10, DEFAULT_SQUIGGLE_LIMITS.lines, SELFIE_SQUIGGLE_LIMITS.lines);
  const maxAmp = clampNumber(stored.maxAmp, 0.1, DEFAULT_SQUIGGLE_LIMITS.amp, SELFIE_SQUIGGLE_LIMITS.amp);
  return {
    maxLines,
    maxAmp,
    lines: clampNumber(stored.lines, 10, maxLines, factory.lines),
    freq: clampNumber(stored.freq, 20, 100, factory.freq),
    amp: clampNumber(stored.amp, 0.1, maxAmp, factory.amp),
    bright: clampNumber(stored.bright, -100, 100, factory.bright),
    contrast: clampNumber(stored.contrast, -100, 100, factory.contrast),
    mod: ["both", "AM", "FM"].includes(stored.mod) ? stored.mod : factory.mod,
    size: clampNumber(stored.size, 25, 100, factory.size),
  };
}

function applySquigglePreset(name) {
  state.squigglePreset = name;
  const preset = name === "selfie" ? getSelfiePreset() : SQUIGGLE_PRESETS[name];
  const limits = name === "selfie" ? { lines: preset.maxLines, amp: preset.maxAmp } : DEFAULT_SQUIGGLE_LIMITS;
  $("#sqLines").max = String(limits.lines);
  $("#sqAmp").max = String(limits.amp);
  for (const [slider, output, value] of [
    ["#sqLines", "#sqLinesValue", preset.lines], ["#sqFreq", "#sqFreqValue", preset.freq],
    ["#sqAmp", "#sqAmpValue", preset.amp], ["#sqBright", "#sqBrightValue", preset.bright],
    ["#sqContrast", "#sqContrastValue", preset.contrast], ["#sqSize", "#sqSizeValue", preset.size],
  ]) {
    $(slider).value = value;
    $(output).textContent = String(value);
  }
  $("#sqMod").value = preset.mod;
  $("#removeBgRow").classList.toggle("hidden", name !== "selfie");
}

function applySquiggleSource(image, preset = "premade") {
  logLine("APP", `squiggle source set (${preset} preset)`);
  clearGalleryDrawing();
  state.premadeSource = preset === "premade" ? "squiggle" : null;
  applySquigglePreset(preset);
  setSquiggleSource(image);
  showView("draw");
  regenerateSquiggle();
}

for (const [slider, output] of [
  ["#sqLines", "#sqLinesValue"], ["#sqFreq", "#sqFreqValue"], ["#sqAmp", "#sqAmpValue"],
  ["#sqBright", "#sqBrightValue"], ["#sqContrast", "#sqContrastValue"], ["#sqSize", "#sqSizeValue"],
]) {
  $(slider).addEventListener("input", () => {
    $(output).textContent = $(slider).value;
    regenerateSquiggle();
  });
}
$("#sqMod").addEventListener("change", regenerateSquiggle);

$("#sqReset").addEventListener("click", () => {
  applySquigglePreset(state.squigglePreset || "premade");
  regenerateSquiggle();
});

/* ---------- selfie ---------- */

let cameraStream = null;

async function startCamera() {
  $("#cameraError").classList.add("hidden");
  // Load and compile the segmentation model while the visitor lines up their
  // shot, so the first background-removal tap does not pay the cold-start cost.
  warmSegmenter().catch((error) => logLine("SELFIE", `segmenter warm-up failed: ${error.message || error}`));
  if (cameraStream) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    showCameraError("This browser can't open a camera. Try Chrome or Safari over HTTPS.");
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 960 }, height: { ideal: 960 } },
      audio: false,
    });
    cameraVideo.srcObject = cameraStream;
  } catch {
    showCameraError("Could not open the camera. Check the browser's camera permission and try again.");
  }
}

function stopCamera() {
  if (!cameraStream) return;
  for (const track of cameraStream.getTracks()) track.stop();
  cameraStream = null;
  cameraVideo.srcObject = null;
}

function showCameraError(message) {
  const box = $("#cameraError");
  box.textContent = message;
  box.classList.remove("hidden");
}

// Mirrored center-crop of the live video, matching what the preview shows.
// 3:4 takes a portrait crop: full height, three quarters of the width.
function captureFrame() {
  const video = cameraVideo;
  const srcHeight = Math.min(video.videoWidth, video.videoHeight);
  const srcWidth = state.selfieSize === "3:4" ? srcHeight * 0.75 : srcHeight;
  const sx = (video.videoWidth - srcWidth) / 2;
  const sy = (video.videoHeight - srcHeight) / 2;
  const outWidth = Math.round(SOURCE_SIZE * (srcWidth / srcHeight));
  const frame = document.createElement("canvas");
  frame.width = outWidth;
  frame.height = SOURCE_SIZE;
  const frameCtx = frame.getContext("2d");
  frameCtx.translate(outWidth, 0);
  frameCtx.scale(-1, 1);
  frameCtx.drawImage(video, sx, sy, srcWidth, srcHeight, 0, 0, outWidth, SOURCE_SIZE);
  return frameCtx.getImageData(0, 0, outWidth, SOURCE_SIZE);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- background removal (on-device ML, vendored TF.js) ---------- */

const REMOVE_BG_KEY = "smallPlotter.removeBackground";
let segmenterPromise = null;
let segmenterWarmupPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`could not load ${src}`));
    document.head.append(script);
  });
}

// Lazily loads the vendored TF.js runtime and the MediaPipe selfie
// segmentation model. Both arrive via plain script tags with the weights
// embedded, so this works offline and straight from file://.
function loadSegmenter() {
  segmenterPromise ||= (async () => {
    if (!window.tf) await loadScript("vendor/tf.min.js");
    if (!window.SELFIE_MODEL) await loadScript("vendor/selfie-model.js");
    const { modelJson, weightsBase64 } = window.SELFIE_MODEL;
    const binary = atob(weightsBase64);
    const weightData = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) weightData[i] = binary.charCodeAt(i);
    return tf.loadGraphModel({
      load: async () => ({
        modelTopology: modelJson.modelTopology,
        weightSpecs: modelJson.weightsManifest.flatMap((group) => group.weights),
        weightData: weightData.buffer,
      }),
    });
  })();
  segmenterPromise.catch(() => { segmenterPromise = null; }); // allow a retry after a failure
  return segmenterPromise;
}

// Run one dummy inference to initialize the TensorFlow backend and compile the
// model's kernels before a real selfie needs them.
function warmSegmenter() {
  segmenterWarmupPromise ||= (async () => {
    const model = await loadSegmenter();
    await tf.ready();
    const [, inputHeight, inputWidth] = model.inputs[0].shape;
    const outputs = tf.tidy(() => {
      const result = model.predict(tf.zeros([1, inputHeight, inputWidth, 3]));
      return Array.isArray(result) ? result : [result];
    });
    try {
      await Promise.all(outputs.map((output) => output.data()));
    } finally {
      for (const output of outputs) output.dispose();
    }
    return model;
  })();
  segmenterWarmupPromise.catch(() => { segmenterWarmupPromise = null; });
  return segmenterWarmupPromise;
}

// Person-probability mask for the photo, one float (0..1) per pixel.
async function personMask(image) {
  const model = await warmSegmenter();
  const [, inputHeight, inputWidth] = model.inputs[0].shape;
  const maskTensor = tf.tidy(() => {
    const input = tf.image.resizeBilinear(tf.browser.fromPixels(image), [inputHeight, inputWidth])
      .toFloat().div(255).expandDims(0);
    const output = model.predict(input);
    const channels = Array.isArray(output) ? output[0] : output;
    // The model emits [background, person] channels; keep the person one.
    const person = channels.squeeze([0]).slice([0, 0, 1], [-1, -1, 1]);
    return tf.image.resizeBilinear(person, [image.height, image.width]);
  });
  const values = await maskTensor.data();
  maskTensor.dispose();
  return values;
}

// Cached background-removed copy of the current capture, so the panel
// checkbox can flip back and forth without re-running the model.
async function removedSelfieImage() {
  if (state.selfieRemoved) return state.selfieRemoved;
  if (state.selfieRemovalPromise) return state.selfieRemovalPromise;
  const original = state.selfieOriginal;
  if (!original) return null;
  const removalPromise = (async () => {
    const copy = new ImageData(new Uint8ClampedArray(original.data), original.width, original.height);
    if (!(await removeBackground(copy)) || state.selfieOriginal !== original) return null;
    state.selfieRemoved = copy;
    return copy;
  })();
  state.selfieRemovalPromise = removalPromise;
  removalPromise.catch(() => {
    if (state.selfieRemovalPromise === removalPromise) state.selfieRemovalPromise = null;
  });
  return removalPromise;
}

// ML background removal: whites out low person-confidence pixels and marks
// them transparent, which the squiggler skips. Returns false when the mask
// looks untrustworthy (almost nobody or almost no background in frame).
async function removeBackground(image) {
  const mask = await personMask(image);
  const { width, height, data } = image;
  // Insurance against channel-order surprises: the subject sits in the
  // center of a selfie, so the center must outscore the corners.
  const at = (x, y) => mask[Math.floor(y) * width + Math.floor(x)];
  const centerScore = at(width / 2, height / 2) + at(width / 2, height * 0.4) + at(width * 0.4, height / 2);
  const cornerScore = at(2, 2) + at(width - 3, 2) + at(2, height * 0.3);
  const person = (index) => (centerScore >= cornerScore ? mask[index] : 1 - mask[index]);

  let kept = 0;
  for (let index = 0; index < width * height; index += 1) {
    if (person(index) >= 0.5) kept += 1;
  }
  const fraction = kept / (width * height);
  if (fraction < 0.08 || fraction > 0.92) return false;

  for (let index = 0; index < width * height; index += 1) {
    if (person(index) >= 0.5) continue;
    const i = index * 4;
    data[i] = 255;
    data[i + 1] = 255;
    data[i + 2] = 255;
    data[i + 3] = 0;
  }
  return true;
}

async function takeSelfie() {
  if (!cameraStream || cameraVideo.readyState < 2) {
    showToast("The camera isn't ready yet.", "error");
    return;
  }
  snapButton.disabled = true;
  const countdown = $("#countdown");
  countdown.classList.remove("hidden");
  for (const step of ["3", "2", "1"]) {
    countdown.textContent = step;
    countdown.classList.remove("tick");
    void countdown.offsetWidth; // restart the pop animation
    countdown.classList.add("tick");
    await wait(1000);
  }
  countdown.classList.add("hidden");

  const flash = $("#flash");
  flash.classList.add("snap");
  const image = captureFrame();
  state.selfieOriginal = image;
  state.selfieRemoved = null;
  state.selfieRemovalPromise = null;
  // Start removal during the shutter flash even when the toggle is off. The
  // result is cached, making a later first tap use already-started work.
  const removalPromise = removedSelfieImage();
  removalPromise.catch(() => {}); // handled if/when the visitor enables it
  await wait(350);
  flash.classList.remove("snap");
  let source = image;
  if (removeBackgroundToggle.checked) {
    try {
      const removed = await removalPromise;
      if (removed) source = removed;
      else {
        setRemoveBackgroundChecked(false);
        showToast("Couldn't pick out the background — keeping the whole photo.", "error");
      }
    } catch (error) {
      logLine("SELFIE", `background removal failed: ${error.message || error}`);
      setRemoveBackgroundChecked(false);
      showToast("Couldn't pick out the background — keeping the whole photo.", "error");
    }
  }
  snapButton.disabled = false;
  applySquiggleSource(source, "selfie");
}

snapButton.addEventListener("click", takeSelfie);
$("#retakeButton").addEventListener("click", () => showView("selfie"));

const SELFIE_SIZE_KEY = "smallPlotter.selfieSize";

function setSelfieSize(size) {
  state.selfieSize = size;
  $("#cameraWrap").classList.toggle("portrait", size === "3:4");
  for (const button of $$("#selfieSizeToggle button")) {
    button.classList.toggle("active", button.dataset.size === size);
  }
  try { localStorage.setItem(SELFIE_SIZE_KEY, size); } catch { /* private mode */ }
}

for (const button of $$("#selfieSizeToggle button")) {
  button.addEventListener("click", () => setSelfieSize(button.dataset.size));
}

setSelfieSize(localStorage.getItem(SELFIE_SIZE_KEY) === "square" ? "square" : "3:4");

const removeBackgroundToggle = $("#removeBackground");
removeBackgroundToggle.checked = localStorage.getItem(REMOVE_BG_KEY) === "1";

function setRemoveBackgroundChecked(checked) {
  removeBackgroundToggle.checked = checked;
  try { localStorage.setItem(REMOVE_BG_KEY, checked ? "1" : "0"); } catch { /* private mode */ }
}

// Flipping the checkbox re-processes the selfie already on the canvas.
removeBackgroundToggle.addEventListener("change", async () => {
  setRemoveBackgroundChecked(removeBackgroundToggle.checked);
  if (removeBackgroundToggle.checked) {
    warmSegmenter().catch((error) => logLine("SELFIE", `segmenter warm-up failed: ${error.message || error}`));
  }
  const original = state.selfieOriginal;
  if (!state.sourceImage || state.squigglePreset !== "selfie" || !original) return;
  if (!removeBackgroundToggle.checked) {
    setSquiggleSource(original);
    regenerateSquiggle();
    return;
  }
  try {
    const removed = await removedSelfieImage();
    if (state.selfieOriginal !== original || !removeBackgroundToggle.checked) return; // stale toggle
    if (!removed) {
      setRemoveBackgroundChecked(false);
      showToast("Couldn't pick out the background — keeping the whole photo.", "error");
      return;
    }
    setSquiggleSource(removed);
    regenerateSquiggle();
  } catch (error) {
    logLine("SELFIE", `background removal failed: ${error.message || error}`);
    setRemoveBackgroundChecked(false);
    showToast("Couldn't pick out the background — keeping the whole photo.", "error");
  }
});

/* ---------- premade pictures ---------- */

function parsePremadeGcode(gcode) {
  const rawStrokes = [];
  let activeStroke = null;
  let x = null;
  let y = null;
  const usesServoPenControl = /^\s*M280\b/im.test(gcode);
  let penDown = false;

  function finishStroke() {
    if (activeStroke?.length > 1) rawStrokes.push(activeStroke);
    activeStroke = null;
  }

  for (const line of gcode.split(/\r?\n/)) {
    const servoMatch = line.match(/^\s*M280\b.*?\bS(-?(?:\d+\.?\d*|\.\d+))/i);
    if (usesServoPenControl && servoMatch) {
      const nextPenDown = Number(servoMatch[1]) >= 100;
      if (penDown && !nextPenDown) finishStroke();
      penDown = nextPenDown;
      if (penDown && Number.isFinite(x) && Number.isFinite(y)) activeStroke = [{ x, y }];
      continue;
    }

    const command = line.match(/^\s*(G0|G1)\b/i)?.[1]?.toUpperCase();
    if (!command) continue;
    // G-code permits adjacent addresses, e.g. `G1 X5.88Y10.88F10000`.
    // Do not require a word boundary before Y: the preceding X value ends in
    // a digit, which is also a word character.
    const xMatch = line.match(/X(-?(?:\d+\.?\d*|\.\d+))/i);
    const yMatch = line.match(/Y(-?(?:\d+\.?\d*|\.\d+))/i);
    if (xMatch) x = Number(xMatch[1]);
    if (yMatch) y = Number(yMatch[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const point = { x, y };

    if (usesServoPenControl) {
      if (!penDown) continue;
      if (!activeStroke) activeStroke = [point];
      else {
        const previous = activeStroke[activeStroke.length - 1];
        if (previous.x !== point.x || previous.y !== point.y) activeStroke.push(point);
      }
      continue;
    }

    if (command === "G0") {
      finishStroke();
      activeStroke = [point];
    } else if (activeStroke) {
      const previous = activeStroke[activeStroke.length - 1];
      if (previous.x !== point.x || previous.y !== point.y) activeStroke.push(point);
    }
  }
  finishStroke();
  if (!rawStrokes.length) throw new Error("This G-code does not contain any drawable paths.");

  const points = rawStrokes.flat();
  const minX = Math.min(...points.map((point) => point.x));
  const maxX = Math.max(...points.map((point) => point.x));
  const minY = Math.min(...points.map((point) => point.y));
  const maxY = Math.max(...points.map((point) => point.y));
  const width = maxX - minX;
  const height = maxY - minY;
  const span = Math.max(width, height);
  if (!Number.isFinite(span) || span <= 0) throw new Error("This G-code has invalid coordinates.");
  const offsetX = (span - width) / 2;
  const offsetY = (span - height) / 2;

  return rawStrokes.map((rawStroke) => {
    const stroke = rawStroke.map((point) => ({
      x: (point.x - minX + offsetX) / span,
      // Plotter coordinates grow upward; canvas coordinates grow downward.
      y: 1 - (point.y - minY + offsetY) / span,
    }));
    stroke.shape = true;
    return stroke;
  });
}

async function openPremade(drawing, button) {
  button.disabled = true;
  logLine("PREMADE", `loading ${drawing.name} preview paths from ${drawing.gcode}`);
  try {
    const response = await fetch(drawing.gcode, { cache: "no-store" });
    if (!response.ok) throw new Error(`${drawing.name} G-code returned HTTP ${response.status}`);
    const gcode = await response.text();
    const strokes = parsePremadeGcode(gcode);
    setSquiggleSource(null);
    clearGalleryDrawing();
    clearSelection();
    state.premadeSource = drawing.name;
    state.strokes = strokes;
    state.undoStack = [];
    state.redoStack = [];
    state.activeStroke = null;
    setDrawingTool("pencil");
    showView("draw");
    render();
    updateUi();
    logLine("PREMADE", `${drawing.name} loaded: ${strokes.length} G-code paths, ${strokes.reduce((sum, stroke) => sum + stroke.length, 0)} points`);
  } catch (error) {
    logLine("PREMADE", `${drawing.name} load failed: ${error.message || error}`);
    showToast(error.message || `Could not load ${drawing.name}.`, "error");
  } finally {
    button.disabled = false;
  }
}

let premadesLoaded = false;
let premadesLoading = null;

function renderPremades(drawings) {
  const grid = $("#premadeGrid");
  grid.replaceChildren();
  for (const drawing of drawings) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "premade-card premade-image-card";
    button.setAttribute("aria-label", `Open ${drawing.name} premade drawing`);
    if (drawing.thumbnail) {
      const preview = document.createElement("img");
      preview.src = drawing.thumbnail;
      preview.alt = "";
      preview.loading = "lazy";
      button.appendChild(preview);
    } else {
      button.classList.add("premade-missing-thumbnail");
      button.textContent = drawing.name;
    }
    button.addEventListener("click", () => openPremade(drawing, button));
    grid.appendChild(button);
  }
}

async function loadPremades() {
  if (premadesLoaded) return;
  if (premadesLoading) return premadesLoading;
  premadesLoading = (async () => {
    try {
      const result = await galleryRequest("/api/premades");
      renderPremades(Array.isArray(result.drawings) ? result.drawings : []);
      premadesLoaded = true;
    } catch (error) {
      logLine("PREMADE", `could not load asset list: ${error.message || error}`);
      showToast("Built-in pictures are temporarily unavailable.", "error");
    } finally {
      premadesLoading = null;
    }
  })();
  return premadesLoading;
}

/* ---------- saved drawings gallery ---------- */

let galleryLoadSequence = 0;

function createDrawingId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function localDrawings() {
  try {
    const drawings = JSON.parse(localStorage.getItem(SAVED_DRAWINGS_KEY));
    return Array.isArray(drawings) ? drawings : [];
  } catch (error) {
    logLine("GALLERY", `could not read local drawings: ${error.message || error}`);
    return [];
  }
}

function writeLocalDrawings(drawings) {
  try {
    localStorage.setItem(SAVED_DRAWINGS_KEY, JSON.stringify(drawings));
    return true;
  } catch (error) {
    logLine("GALLERY", `could not write local drawings: ${error.message || error}`);
    return false;
  }
}

function upsertLocalDrawing(drawing) {
  const drawings = localDrawings();
  const index = drawings.findIndex((item) => item.id === drawing.id);
  if (index === -1) drawings.push(drawing);
  else drawings[index] = drawing;
  return writeLocalDrawings(drawings);
}

function removeLocalDrawing(id) {
  return writeLocalDrawings(localDrawings().filter((drawing) => drawing.id !== id));
}

async function galleryRequest(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  });
  let result = {};
  try { result = await response.json(); } catch { /* response had no JSON */ }
  if (!response.ok) throw new Error(result.error || `Gallery returned HTTP ${response.status}`);
  return result;
}

function mergedDrawings(publicDrawings, browserDrawings) {
  const byId = new Map();
  for (const drawing of browserDrawings) byId.set(drawing.id, { ...drawing, localOnly: drawing.localOnly !== false });
  for (const drawing of publicDrawings) byId.set(drawing.id, { ...drawing, localOnly: false });
  const drawings = Array.from(byId.values());
  if ($("#gallerySort").value === "popular") {
    drawings.sort((a, b) => (Number(b.prints) || 0) - (Number(a.prints) || 0) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
  } else {
    drawings.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }
  return drawings;
}

function paintDrawingPreview(previewCanvas, strokes) {
  const previewContext = previewCanvas.getContext("2d");
  const size = previewCanvas.width;
  previewContext.setTransform(1, 0, 0, 1, 0, 0);
  previewContext.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
  previewContext.fillStyle = "#fff";
  previewContext.fillRect(0, 0, previewCanvas.width, previewCanvas.height);
  for (const stroke of strokes) drawStrokeOn(previewContext, size, stroke, Math.max(1.5, size / 210));
}

function galleryDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Saved drawing" : date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function renderGallery() {
  const gallery = $("#savedGallery");
  gallery.replaceChildren();
  for (const drawing of state.galleryDrawings) {
    const card = document.createElement("article");
    card.className = "saved-drawing-card";

    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "saved-card-open";
    const remixDescription = drawing.remixOf
      ? `, remix of ${drawing.remixOf.name} by ${drawing.remixOf.artist}`
      : "";
    openButton.setAttribute("aria-label", `Open ${drawing.name} by ${drawing.artist}${remixDescription}`);
    const preview = document.createElement("canvas");
    preview.width = 300;
    preview.height = 300;
    paintDrawingPreview(preview, deserializeStrokes(drawing.strokes));
    const copy = document.createElement("span");
    copy.className = "saved-card-copy";
    const title = document.createElement("strong");
    title.textContent = drawing.name;
    const artist = document.createElement("span");
    artist.textContent = `by ${drawing.artist}`;
    const remix = drawing.remixOf && document.createElement("span");
    if (remix) {
      remix.className = "saved-card-remix";
      remix.textContent = `↪ Remix of ${drawing.remixOf.name} by ${drawing.remixOf.artist}`;
    }
    const meta = document.createElement("span");
    meta.className = "saved-card-meta";
    const date = document.createElement("span");
    date.textContent = drawing.localOnly ? "On this browser" : galleryDate(drawing.createdAt);
    const prints = document.createElement("span");
    prints.textContent = `${Number(drawing.prints) || 0} print${Number(drawing.prints) === 1 ? "" : "s"}`;
    meta.append(date, prints);
    copy.append(title, artist);
    if (remix) copy.appendChild(remix);
    copy.appendChild(meta);
    openButton.append(preview, copy);
    openButton.addEventListener("click", () => openGalleryDrawing(drawing));
    card.appendChild(openButton);

    if (state.galleryDeleteMode && state.adminUnlocked) {
      const deleteButton = document.createElement("button");
      deleteButton.type = "button";
      deleteButton.className = "gallery-delete-button";
      deleteButton.textContent = "Delete";
      deleteButton.addEventListener("click", () => deleteGalleryDrawing(drawing));
      card.appendChild(deleteButton);
    }
    gallery.appendChild(card);
  }
  $("#galleryStatus").classList.toggle("hidden", state.galleryDrawings.length > 0);
  if (!state.galleryDrawings.length) $("#galleryStatus").textContent = "No drawings have been saved yet. Make the first one!";
}

async function loadGallery() {
  const sequence = ++galleryLoadSequence;
  $("#galleryStatus").classList.remove("hidden");
  $("#galleryStatus").textContent = "Loading saved drawings…";
  let publicDrawings = [];
  let publicError = null;
  try {
    const result = await galleryRequest(`/api/drawings?sort=${encodeURIComponent($("#gallerySort").value)}`);
    publicDrawings = result.drawings || [];
  } catch (error) {
    publicError = error;
    logLine("GALLERY", `public gallery unavailable: ${error.message || error}`);
  }
  if (sequence !== galleryLoadSequence) return;
  state.galleryDrawings = mergedDrawings(publicDrawings, localDrawings());
  renderGallery();
  if (publicError && !state.galleryDrawings.length) $("#galleryStatus").textContent = "Public drawings are temporarily unavailable.";
  else if (publicError) showToast("Showing drawings saved in this browser; the public gallery is offline.", "error");
}

function updateSavedDrawingBanner() {
  const drawing = state.galleryDrawing;
  $("#savedDrawingBanner").classList.toggle("hidden", !drawing);
  if (!drawing) return;
  $("#savedDrawingAttribution").textContent = `Editing a copy of ${drawing.name} by ${drawing.artist}`;
  const count = Number(drawing.prints) || 0;
  $("#savedDrawingPrints").textContent = `${count} public print${count === 1 ? "" : "s"}`;
}

function clearGalleryDrawing() {
  state.galleryDrawing = null;
  state.galleryCopyDirty = false;
  updateSavedDrawingBanner();
}

function openGalleryDrawing(drawing) {
  state.sourceImage = null;
  state.premadeSource = null;
  squigglePanel.classList.add("hidden");
  state.galleryDrawing = { ...drawing };
  state.galleryCopyDirty = false;
  clearSelection();
  state.strokes = deserializeStrokes(drawing.strokes);
  state.undoStack = [];
  state.redoStack = [];
  state.activeStroke = null;
  $("#retakeButton").classList.add("hidden");
  updateSavedDrawingBanner();
  showView("draw");
  render();
  updateUi();
  logLine("GALLERY", `opened editable copy of ${drawing.id} (${drawing.name} by ${drawing.artist}); original remains unchanged`);
}

async function deleteGalleryDrawing(drawing) {
  if (!state.adminUnlocked || !state.galleryDeleteMode) return;
  if (!window.confirm(`Delete “${drawing.name}” by ${drawing.artist}?`)) return;
  try {
    if (!drawing.localOnly) {
      await galleryRequest(`/api/drawings/${encodeURIComponent(drawing.id)}`, {
        method: "DELETE",
        headers: { "x-admin-password": ADMIN_PASSWORD },
      });
    }
    removeLocalDrawing(drawing.id);
    showToast(`Deleted ${drawing.name}.`);
    await loadGallery();
  } catch (error) {
    showToast(error.message || "Could not delete that drawing.", "error");
  }
}

async function deleteAllGalleryDrawings() {
  if (!state.adminUnlocked) return;
  if (!window.confirm("Are you sure you want to permanently delete ALL saved drawings? This cannot be undone.")) return;
  const button = $("#deleteAllDrawings");
  button.disabled = true;
  try {
    await galleryRequest("/api/drawings", {
      method: "DELETE",
      headers: { "x-admin-password": ADMIN_PASSWORD },
    });
    writeLocalDrawings([]);
    state.galleryDrawings = [];
    renderGallery();
    showToast("All saved drawings were deleted.");
  } catch (error) {
    showToast(error.message || "Could not delete saved drawings.", "error");
  } finally {
    button.disabled = false;
  }
}

function openSaveDrawingModal() {
  if (!state.strokes.length || state.sourceImage) return;
  $("#drawingName").value = "";
  $("#drawerName").value = "";
  $("#savePreviewName").textContent = "Your drawing";
  $("#savePreviewArtist").textContent = "Your name";
  const remixNote = $("#saveRemixNote");
  remixNote.classList.toggle("hidden", !state.galleryDrawing);
  remixNote.textContent = state.galleryDrawing
    ? `↪ This will be saved as a remix of ${state.galleryDrawing.name} by ${state.galleryDrawing.artist}.`
    : "";
  paintDrawingPreview($("#saveDrawingPreview"), state.strokes);
  $("#saveDrawingModal").classList.remove("hidden");
  $("#drawingName").focus();
}

function closeSaveDrawingModal() {
  if ($("#confirmSaveDrawing").classList.contains("saving")) return;
  $("#saveDrawingModal").classList.add("hidden");
}

function updateSaveCaption() {
  $("#savePreviewName").textContent = $("#drawingName").value.trim() || "Your drawing";
  $("#savePreviewArtist").textContent = $("#drawerName").value.trim() || "Your name";
}

async function saveDrawing(event) {
  event.preventDefault();
  const name = $("#drawingName").value.trim();
  const artist = $("#drawerName").value.trim();
  if (!name || !artist) return;
  const button = $("#confirmSaveDrawing");
  button.disabled = true;
  button.classList.add("saving");
  $(".save-submit-label").textContent = "Saving…";
  const draft = {
    // A saved-gallery edit is a fork, never an overwrite. Every save receives
    // a fresh ID so neither localStorage nor the public API can replace the
    // drawing that was opened.
    id: createDrawingId(),
    name,
    artist,
    strokes: serializeStrokes(state.strokes),
    createdAt: new Date().toISOString(),
    prints: 0,
    localOnly: true,
  };
  if (state.galleryDrawing) {
    draft.remixOf = {
      id: state.galleryDrawing.id,
      name: state.galleryDrawing.name,
      artist: state.galleryDrawing.artist,
    };
    logLine("GALLERY", `saving new drawing ${draft.id} from edited copy of ${state.galleryDrawing.id}; source remains unchanged`);
  }
  const savedLocally = upsertLocalDrawing(draft);
  const animationStarted = performance.now();
  let published = null;
  let publishError = null;
  try {
    const result = await galleryRequest("/api/drawings", { method: "POST", body: JSON.stringify(draft) });
    published = { ...result.drawing, localOnly: false };
    upsertLocalDrawing(published);
    logLine("GALLERY", `published ${published.id} (${published.name} by ${published.artist})`);
  } catch (error) {
    publishError = error;
    logLine("GALLERY", `public save failed for ${draft.id}: ${error.message || error}`);
  }
  const remainingAnimation = 650 - (performance.now() - animationStarted);
  if (remainingAnimation > 0) await wait(remainingAnimation);
  button.disabled = false;
  button.classList.remove("saving");
  $(".save-submit-label").textContent = "Save publicly";
  $("#saveDrawingModal").classList.add("hidden");
  if (published) showToast(`${name} by ${artist} is now public.`);
  else if (savedLocally) showToast(`Saved in this browser, but publishing failed: ${publishError?.message || "server unavailable"}`, "error");
  else showToast("The drawing could not be saved.", "error");
}

async function recordGalleryPrint(sourceDrawing = state.galleryCopyDirty ? null : state.galleryDrawing) {
  if (!sourceDrawing) return;
  let drawing = { ...sourceDrawing, prints: (Number(sourceDrawing.prints) || 0) + 1 };
  upsertLocalDrawing(drawing);
  if (state.galleryDrawing?.id === drawing.id) {
    state.galleryDrawing = drawing;
    updateSavedDrawingBanner();
  }
  if (drawing.localOnly) return;
  try {
    const result = await galleryRequest(`/api/drawings/${encodeURIComponent(drawing.id)}/print`, { method: "POST" });
    drawing = { ...result.drawing, localOnly: false };
    upsertLocalDrawing(drawing);
    if (state.galleryDrawing?.id === drawing.id) {
      state.galleryDrawing = drawing;
      updateSavedDrawingBanner();
    }
    logLine("GALLERY", `recorded print for ${drawing.id}`);
  } catch (error) {
    logLine("GALLERY", `could not record print for ${drawing.id}: ${error.message || error}`);
  }
}

saveDrawingButton.addEventListener("click", openSaveDrawingModal);
$("#closeSaveDrawing").addEventListener("click", closeSaveDrawingModal);
$("#cancelSaveDrawing").addEventListener("click", closeSaveDrawingModal);
$("#saveDrawingForm").addEventListener("submit", saveDrawing);
$("#drawingName").addEventListener("input", updateSaveCaption);
$("#drawerName").addEventListener("input", updateSaveCaption);
$("#saveDrawingModal").addEventListener("click", (event) => {
  if (event.target === $("#saveDrawingModal")) closeSaveDrawingModal();
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("#saveDrawingModal").classList.contains("hidden")) closeSaveDrawingModal();
  // Drawing-tool shortcuts. Only on the draw view, and never while
  // typing in a field, holding a modifier, or with a dialog open.
  // Tools: V select, P pencil, L line, R rectangle, E ellipse, F fill,
  // X eraser. With Select: arrows nudge, Delete removes, Escape clears.
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (views.draw.classList.contains("hidden")) return;
  if (!$("#saveDrawingModal").classList.contains("hidden")) return;
  const target = event.target;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
  const toolKeys = { v: "select", p: "pencil", l: "line", r: "rectangle", e: "ellipse", f: "fill", x: "eraser" };
  const key = event.key.toLowerCase();
  if (key === "escape") { if (state.selection.length) { clearSelection(); render(); } return; }
  if ((key === "delete" || key === "backspace") && state.drawingTool === "select") { deleteSelection(); return; }
  if (key.startsWith("arrow") && state.drawingTool === "select" && state.selection.length) {
    event.preventDefault();
    const step = event.shiftKey ? 2 : 0.2;
    nudgeSelection(
      key === "arrowright" ? step : key === "arrowleft" ? -step : 0,
      key === "arrowdown" ? step : key === "arrowup" ? -step : 0,
    );
    return;
  }
  if (toolKeys[key]) setDrawingTool(toolKeys[key]);
});
$("#gallerySort").addEventListener("change", loadGallery);
$("#deleteAllDrawings").addEventListener("click", deleteAllGalleryDrawings);

/* ---------- navigation ---------- */

$("#goDraw").addEventListener("click", () => {
  // Freehand mode starts fresh: squiggle strokes have no clear/undo controls.
  if (state.sourceImage || state.galleryDrawing || state.premadeSource) {
    setSquiggleSource(null);
    clearGalleryDrawing();
    clearSelection();
    state.premadeSource = null;
    state.strokes = [];
    state.undoStack = [];
    state.redoStack = [];
    state.activeStroke = null;
  }
  setDrawingTool("pencil");
  showView("draw");
  updateUi();
});
$("#goSelfie").addEventListener("click", () => showView("selfie"));
$("#goPremade").addEventListener("click", () => showView("premade"));
$("#backFromDraw").addEventListener("click", () => {
  if (state.galleryDrawing) {
    clearGalleryDrawing();
    clearSelection();
    state.strokes = [];
    showView("premade");
    updateUi();
  } else if (state.premadeSource) {
    setSquiggleSource(null);
    clearSelection();
    state.premadeSource = null;
    state.strokes = [];
    state.undoStack = [];
    state.redoStack = [];
    state.activeStroke = null;
    showView("premade");
    updateUi();
  } else {
    showView("splash");
  }
});
$("#backFromSelfie").addEventListener("click", () => showView("splash"));
$("#backFromPremade").addEventListener("click", () => showView("splash"));

/* ---------- buttons + panels ---------- */

undoButton.addEventListener("click", undo);
redoButton.addEventListener("click", redo);
clearButton.addEventListener("click", clearDrawing);
drawButton.addEventListener("click", sendToPlotter);
downloadButton.addEventListener("click", downloadGcode);
$("#testButton").addEventListener("click", testConnection);

// Keeps casual visitors out of the machine controls. The password lives in
// this client-side script, so it is a speed bump, not real security.
const ADMIN_PASSWORD = "meowl";

function lockAdmin() {
  state.adminUnlocked = false;
  state.galleryDeleteMode = false;
  $("#galleryDeleteMode").checked = false;
  $("#adminPassword").value = "";
  $("#adminLock").classList.remove("hidden");
  $("#adminContent").classList.add("hidden");
  renderGallery();
}

adminButton.addEventListener("click", () => {
  const open = adminPanel.classList.contains("hidden");
  adminPanel.classList.toggle("hidden", !open);
  adminPanel.setAttribute("aria-hidden", String(!open));
  adminButton.setAttribute("aria-expanded", String(open));
  // Every open starts locked. Once an admin explicitly enables gallery delete
  // mode, closing the panel leaves those buttons visible for gallery cleanup;
  // opening Admin again resets and re-locks the controls.
  if (open) {
    lockAdmin();
    $("#adminPassword").focus();
  }
});

function unlockAdmin() {
  if ($("#adminPassword").value !== ADMIN_PASSWORD) {
    $("#adminPassword").value = "";
    showToast("Wrong password.", "error");
    return;
  }
  state.adminUnlocked = true;
  $("#adminLock").classList.add("hidden");
  $("#adminContent").classList.remove("hidden");
}

$("#adminUnlock").addEventListener("click", unlockAdmin);
$("#adminPassword").addEventListener("keydown", (event) => {
  if (event.key === "Enter") unlockAdmin();
});

$("#galleryDeleteMode").addEventListener("change", () => {
  state.galleryDeleteMode = state.adminUnlocked && $("#galleryDeleteMode").checked;
  renderGallery();
});

/* ---------- logs panel ---------- */

const logsPanel = $("#logsPanel");

function lockLogs() {
  $("#logsPassword").value = "";
  $("#logsLock").classList.remove("hidden");
  $("#logsOutput").classList.add("hidden");
}

function unlockLogs() {
  if ($("#logsPassword").value !== ADMIN_PASSWORD) {
    $("#logsPassword").value = "";
    showToast("Wrong password.", "error");
    return;
  }
  $("#logsLock").classList.add("hidden");
  const output = $("#logsOutput");
  output.classList.remove("hidden");
  output.textContent = logBuffer.join("\n") || "No log entries yet.";
  output.scrollTop = output.scrollHeight;
}

$("#logsButton").addEventListener("click", () => {
  const open = !logsPanel.classList.contains("open");
  logsPanel.classList.toggle("open", open);
  logsPanel.setAttribute("aria-hidden", String(!open));
  $("#logsButton").setAttribute("aria-expanded", String(open));
  lockLogs(); // every open starts locked; closing forgets the unlock
  if (open) $("#logsPassword").focus();
});
$("#closeLogs").addEventListener("click", () => $("#logsButton").click());
$("#logsUnlock").addEventListener("click", unlockLogs);
$("#logsPassword").addEventListener("keydown", (event) => {
  if (event.key === "Enter") unlockLogs();
});

/* ---------- drawing area defaults ---------- */

const DRAWING_AREA_DEFAULTS = [["#workWidth", 118], ["#workHeight", 118], ["#drawFeed", 18000], ["#travelFeed", 30000]];

$("#drawingAreaReset").addEventListener("click", () => {
  for (const [selector, value] of DRAWING_AREA_DEFAULTS) $(selector).value = value;
  $("#drawFeedValue").textContent = `${feeds().draw} mm/min`;
  $("#travelFeedValue").textContent = `${feeds().travel} mm/min`;
  saveAppSettings();
  updateUi();
  logLine("APP", "drawing area settings reset to defaults");
});

const selfieDefaultInputs = [
  ["#defLines", "lines"], ["#maxLines", "maxLines"],
  ["#defAmp", "amp"], ["#maxAmp", "maxAmp"], ["#defFreq", "freq"],
  ["#defBright", "bright"], ["#defContrast", "contrast"], ["#defMod", "mod"],
  ["#defSize", "size"],
];

function populateSelfieDefaults() {
  const preset = getSelfiePreset();
  $("#defLines").max = String(preset.maxLines);
  $("#defAmp").max = String(preset.maxAmp);
  for (const [selector, key] of selfieDefaultInputs) $(selector).value = String(preset[key]);
}

for (const [selector] of selfieDefaultInputs) {
  $(selector).addEventListener("change", () => {
    const stored = {};
    for (const [inputSelector, key] of selfieDefaultInputs) stored[key] = $(inputSelector).value;
    localStorage.setItem(SELFIE_PRESET_KEY, JSON.stringify(stored));
    populateSelfieDefaults(); // reflect clamped values back into the fields
  });
}

$("#selfieDefaultsReset").addEventListener("click", () => {
  localStorage.removeItem(SELFIE_PRESET_KEY);
  populateSelfieDefaults();
  showToast("Selfie defaults restored to factory values.");
});

populateSelfieDefaults();

gcodeButton.addEventListener("click", () => {
  const open = !gcodePanel.classList.contains("open");
  gcodePanel.classList.toggle("open", open);
  gcodePanel.setAttribute("aria-hidden", String(!open));
  gcodeButton.setAttribute("aria-expanded", String(open));
  if (open) refreshGcodePreview();
});
$("#closeGcode").addEventListener("click", () => gcodeButton.click());

for (const input of [$("#workWidth"), $("#workHeight"), $("#drawFeed"), $("#travelFeed")]) {
  input.addEventListener("input", () => {
    $("#drawFeedValue").textContent = `${feeds().draw} mm/min`;
    $("#travelFeedValue").textContent = `${feeds().travel} mm/min`;
    updateUi();
  });
}

for (const id of PERSISTED_SETTING_IDS) {
  const input = document.getElementById(id);
  input.addEventListener(input.type === "checkbox" || input.tagName === "SELECT" ? "change" : "input", saveAppSettings);
}

/* ---------- SVG import ---------- */

for (const selector of ["#goSvg", "#importSvgButton"]) {
  $(selector).addEventListener("click", () => $("#svgFile").click());
}
// Read an SVG file as text, transparently decompressing .svgz (gzip)
// files, which Inkscape and friends produce and a plain text read would
// hand the importer as binary garbage.
async function readSvgFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This is a compressed SVG (.svgz) and this browser cannot decompress it. Unzip it first.");
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).text();
  }
  return new TextDecoder().decode(bytes);
}

// Load SVG text through the monochrome importer (svg-import.js): shapes
// become strokes in the one pen, solid fills hatch, white fills stay
// blank paper, and lines behind a later opaque fill are removed. File
// imports are additive (`{ additive: true }`): they land on top of
// whatever is already on the pane instead of clearing it, so several
// SVGs can be collaged. Every import fits the full bed, first or not,
// stacked exactly on top of the last — drag the top one away with the
// select tool to get at the layer underneath.
async function importSvgText(text, name, options = {}) {
  const { width: bedWidth, height: bedHeight } = dimensions();
  const importProgress = $("#importProgress");
  // importSvg yields between chunks, so this stays live on big files
  // instead of freezing the tab until the whole import lands.
  const onProgress = (done, total, label) => {
    importProgress.textContent = total > 0 ? `${label}… ${Math.round((done / total) * 100)}%` : `${label}…`;
    importProgress.classList.remove("hidden");
  };
  const parsed = await PlotterSvg.importSvg(text, svgFillStrokes, onProgress);
  const imported = PlotterSvg.fitToBed(parsed, bedWidth, bedHeight);
  const groupId = nextGroupId();
  for (const stroke of imported) stroke.group = groupId;
  // Replace the current artwork only after the complete import succeeds.
  snapshot();
  setSquiggleSource(null);
  const additive = options.additive === true && state.strokes.length > 0;
  if (additive) {
    markGalleryCopyEdited();
    state.premadeSource = null;
    state.strokes = state.strokes.concat(imported);
  } else {
    clearGalleryDrawing();
    state.premadeSource = null;
    state.strokes = imported;
  }
  state.activeStroke = null;
  setDrawingTool("select");
  selectStrokes(imported);
  showView("draw");
  render(); updateUi();
  // The importer degrades instead of rejecting: say what was dropped or
  // approximated so a missing label/effect is not a silent surprise.
  const notes = [];
  const skippedInfo = imported.skipped;
  if (skippedInfo) {
    const ignored = [];
    const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    if (skippedInfo.text) ignored.push(plural(skippedInfo.text, "text label"));
    const elementCount = Object.values(skippedInfo.elements).reduce((sum, count) => sum + count, 0);
    if (elementCount) ignored.push(plural(elementCount, "unsupported element"));
    if (skippedInfo.invalidPaths) ignored.push(plural(skippedInfo.invalidPaths, "invalid path"));
    if (skippedInfo.paintDropped) ignored.push(plural(skippedInfo.paintDropped, "unresolvable paint"));
    if (ignored.length) notes.push(`ignored ${ignored.join(", ")}`);
    if (skippedInfo.paint) notes.push("gradients/patterns treated as solid");
    if (skippedInfo.dashes) notes.push("dashes drawn solid");
    if (skippedInfo.markers) notes.push("arrow markers dropped");
    if (skippedInfo.effects) notes.push("clips/masks/filters ignored");
  } else if (imported.skippedText > 0) {
    notes.push(`ignored ${imported.skippedText} text label${imported.skippedText === 1 ? "" : "s"}`);
  }
  const skipped = notes.length ? `; ${notes.join("; ")}` : "";
  showToast(`${additive ? "Added" : "Imported"} ${name} — ${imported.length} paths${skipped}`);
  logLine("SVG", `${additive ? "added" : "imported"} ${name}: ${imported.length} paths, ${imported.reduce((sum, stroke) => sum + stroke.length, 0)} points${skipped}`);
  // NOTE: this does not hide #importProgress. The caller hides it last,
  // after re-enabling its own buttons, so the progress line's final
  // mutation happens with the buttons already restored (the browser
  // checks wait on exactly that ordering).
}

$("#svgFile").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  $("#importSvgButton").disabled = true;
  $("#goSvg").disabled = true;
  try {
    await importSvgText(await readSvgFile(file), file.name, { additive: true });
  } catch (error) {
    showToast(error.message || "Could not import this SVG.", "error");
  } finally {
    event.target.value = "";
    $("#importSvgButton").disabled = false;
    $("#goSvg").disabled = false;
    $("#importProgress").classList.add("hidden");
  }
});

window.addEventListener("resize", resizeCanvas);
showView("splash");
resizeCanvas();
updateUi();
logLine("APP", `Small Plotter started (${navigator.userAgent}; page=${window.location.protocol})`);
