/* Small Plotter — standalone browser application, no server required. */

const PEN_DOWN = ["M280 P0 S115", "G4 P25"];
const PEN_UP = ["M280 P0 S95", "G4 P25"];
const JOB_START = ["M280 P0 S95", "G4 P60", "G28 ; home axes with the pen lifted"];
const JOB_END = ["M280 P0 S50", "G4 P40", "G28", "M84"];

const INK = "#4a6cf7";
const SOURCE_SIZE = 480; // px; square raster used for selfie / premade squiggling
const PREMADE = ["😀", "🐱", "⭐", "❤️", "🌷", "🚀"];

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
};

const $ = (selector) => document.querySelector(selector);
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
const toast = $("#toast");

function safeNumber(value, fallback, minimum = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum ? number : fallback;
}

function dimensions() {
  return {
    width: safeNumber($("#workWidth").value, 120, 1),
    height: safeNumber($("#workHeight").value, 120, 1),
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

function drawStroke(stroke) {
  if (!stroke.length) return;
  const size = state.canvasSize;
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1.35;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.beginPath();
  if (stroke.length === 1) {
    ctx.fillStyle = INK;
    ctx.arc(stroke[0].x * size, stroke[0].y * size, .68, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  // Quadratic curves through segment midpoints keep the live line smooth.
  ctx.moveTo(stroke[0].x * size, stroke[0].y * size);
  for (let i = 1; i < stroke.length - 1; i += 1) {
    const midX = (stroke[i].x + stroke[i + 1].x) / 2 * size;
    const midY = (stroke[i].y + stroke[i + 1].y) / 2 * size;
    ctx.quadraticCurveTo(stroke[i].x * size, stroke[i].y * size, midX, midY);
  }
  const last = stroke[stroke.length - 1];
  ctx.lineTo(last.x * size, last.y * size);
  ctx.stroke();
}

function render() {
  ctx.clearRect(0, 0, state.canvasSize, state.canvasSize);
  state.strokes.forEach((stroke) => drawStroke(stroke));
  if (state.activeStroke) drawStroke(state.activeStroke);
}

function updateUi() {
  const hasStrokes = state.strokes.length > 0;
  const squiggleMode = Boolean(state.sourceImage);
  drawButton.disabled = !hasStrokes;
  undoButton.disabled = squiggleMode || !state.undoStack.length;
  redoButton.disabled = squiggleMode || !state.redoStack.length;
  clearButton.disabled = squiggleMode || !hasStrokes;
  downloadButton.disabled = !hasStrokes;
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
  // bloats the job, so they just get a light simplify.
  return stroke.squiggle ? simplifyStroke(stroke, 0.0004) : smoothStroke(stroke);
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

  let penPosition = null;
  state.strokes.forEach((originalStroke, index) => {
    let stroke = plotReadyStroke(originalStroke);
    // Squiggle lines plot serpentine-style: start each line at whichever end
    // is nearer the pen, instead of always travelling back to the same edge.
    if (originalStroke.squiggle && penPosition && stroke.length > 1) {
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

// Timestamped names keep repeat jobs from overwriting each other on the SD card.
function autoFileName() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `plot-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.gcode`;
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
  const uploadUrl = new URL(`${baseUrl}/rr_upload`);
  uploadUrl.searchParams.set("name", `0:/gcodes/${filename}`);
  uploadUrl.searchParams.set("time", new Date().toISOString().slice(0, 19));
  uploadUrl.searchParams.set("crc32", payload.crc32);
  logLine("UPLOAD", `${jobId} prepared ${payload.byteLength} bytes crc32=${payload.crc32}`);

  // One recovery attempt handles a stale Firefox keep-alive connection. It
  // uses the same unique filename and CRC, so a complete first attempt is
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
  state.undoStack.push(state.strokes.slice());
  if (state.undoStack.length > 50) state.undoStack.shift();
  state.redoStack = [];
}

function addPoint(event) {
  const point = normalizedEventPoint(event);
  const last = state.activeStroke[state.activeStroke.length - 1];
  if (!last || distance(last, point) > 0.0014) state.activeStroke.push(point);
}

canvas.addEventListener("pointerdown", (event) => {
  if (state.sourceImage) return; // squiggle mode: the sliders own the canvas
  if (event.button !== undefined && event.button !== 0) return;
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  state.activeStroke = [normalizedEventPoint(event)];
  updateUi();
  render();
});

canvas.addEventListener("pointermove", (event) => {
  if (!state.activeStroke) return;
  event.preventDefault();
  const coalesced = event.getCoalescedEvents ? event.getCoalescedEvents() : [];
  for (const pointEvent of coalesced.length ? coalesced : [event]) addPoint(pointEvent);
  render();
});

function finishStroke(event) {
  if (!state.activeStroke) return;
  if (event && canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  snapshot();
  state.strokes = state.strokes.concat([state.activeStroke]);
  state.activeStroke = null;
  render();
  updateUi();
}

canvas.addEventListener("pointerup", finishStroke);
canvas.addEventListener("pointercancel", finishStroke);

function undo() {
  if (!state.undoStack.length) return;
  state.redoStack.push(state.strokes);
  state.strokes = state.undoStack.pop();
  render();
  updateUi();
}

function redo() {
  if (!state.redoStack.length) return;
  state.undoStack.push(state.strokes);
  state.strokes = state.redoStack.pop();
  render();
  updateUi();
}

function clearDrawing() {
  if (!state.strokes.length) return;
  snapshot();
  state.strokes = [];
  setSquiggleSource(null);
  render();
  updateUi();
}

/* ---------- squiggle (after mitxela's plotterfun squiggle.js) ---------- */

function squiggleParams() {
  return {
    lineCount: Math.min(safeNumber($("#sqLines").value, 40, 1), 60),
    frequency: safeNumber($("#sqFreq").value, 60, 1),
    amplitude: safeNumber($("#sqAmp").value, 1.5, 0.1),
    brightness: Number($("#sqBright").value) || 0,
    contrast: Number($("#sqContrast").value) || 0,
    modulation: $("#sqMod").value,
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
  const { lineCount, frequency, amplitude, brightness, contrast, modulation } = squiggleParams();
  const getPixel = pixelProcessor(image, brightness, contrast);
  const { width, height } = image;
  const spacing = width / lineCount;
  // The frequency slider counts full sine cycles down the page at full black.
  const omegaMax = (2 * Math.PI * frequency) / height; // rad per px
  const maxPhaseStep = Math.PI / 4;
  const strokes = [];

  for (let lineIndex = 0; lineIndex < lineCount; lineIndex += 1) {
    const x = spacing * (lineIndex + 0.5);
    let phase = 0;
    let y = 0;
    const line = [];
    while (true) {
      const z = getPixel(x, Math.min(y, height - 1));
      const zAmp = modulation === "FM" ? 255 : z;
      const zFreq = modulation === "AM" ? 255 : z;
      const r = amplitude * zAmp / lineCount;
      line.push({
        x: Math.max(0, Math.min(1, (x + Math.sin(phase) * r) / width)),
        y: y / height,
      });
      if (y >= height) break;
      const omega = omegaMax * zFreq / 255;
      const step = omega > 0 ? Math.min(3, Math.max(0.25, maxPhaseStep / omega)) : 3;
      y = Math.min(y + step, height);
      phase += omega * step;
    }
    line.squiggle = true;
    strokes.push(line);
  }
  return strokes;
}

function setSquiggleSource(image) {
  state.sourceImage = image;
  squigglePanel.classList.toggle("hidden", !image);
  plottingBed.classList.toggle("readonly", Boolean(image));
  $(".canvas-actions").classList.toggle("hidden", Boolean(image));
  $("#retakeButton").classList.toggle("hidden", !(image && state.squigglePreset === "selfie"));
}

function regenerateSquiggle() {
  if (!state.sourceImage) return;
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
  premade: { lines: 40, freq: 60, amp: 1.5, bright: 0, contrast: 0, mod: "both" },
  selfie: { lines: 45, freq: 90, amp: 1.7, bright: 0, contrast: 40, mod: "AM" },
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
  return {
    lines: clampNumber(stored.lines, 10, 60, factory.lines),
    freq: clampNumber(stored.freq, 20, 100, factory.freq),
    amp: clampNumber(stored.amp, 0.1, 3, factory.amp),
    bright: clampNumber(stored.bright, -100, 100, factory.bright),
    contrast: clampNumber(stored.contrast, -100, 100, factory.contrast),
    mod: ["both", "AM", "FM"].includes(stored.mod) ? stored.mod : factory.mod,
  };
}

function applySquigglePreset(name) {
  state.squigglePreset = name;
  const preset = name === "selfie" ? getSelfiePreset() : SQUIGGLE_PRESETS[name];
  for (const [slider, output, value] of [
    ["#sqLines", "#sqLinesValue", preset.lines], ["#sqFreq", "#sqFreqValue", preset.freq],
    ["#sqAmp", "#sqAmpValue", preset.amp], ["#sqBright", "#sqBrightValue", preset.bright],
    ["#sqContrast", "#sqContrastValue", preset.contrast],
  ]) {
    $(slider).value = value;
    $(output).textContent = String(value);
  }
  $("#sqMod").value = preset.mod;
}

function applySquiggleSource(image, preset = "premade") {
  logLine("APP", `squiggle source set (${preset} preset)`);
  applySquigglePreset(preset);
  setSquiggleSource(image);
  showView("draw");
  regenerateSquiggle();
}

for (const [slider, output] of [
  ["#sqLines", "#sqLinesValue"], ["#sqFreq", "#sqFreqValue"], ["#sqAmp", "#sqAmpValue"],
  ["#sqBright", "#sqBrightValue"], ["#sqContrast", "#sqContrastValue"],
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
function captureFrame() {
  const video = cameraVideo;
  const side = Math.min(video.videoWidth, video.videoHeight);
  const sx = (video.videoWidth - side) / 2;
  const sy = (video.videoHeight - side) / 2;
  const frame = document.createElement("canvas");
  frame.width = SOURCE_SIZE;
  frame.height = SOURCE_SIZE;
  const frameCtx = frame.getContext("2d");
  frameCtx.translate(SOURCE_SIZE, 0);
  frameCtx.scale(-1, 1);
  frameCtx.drawImage(video, sx, sy, side, side, 0, 0, SOURCE_SIZE, SOURCE_SIZE);
  return frameCtx.getImageData(0, 0, SOURCE_SIZE, SOURCE_SIZE);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  await wait(350);
  flash.classList.remove("snap");
  snapButton.disabled = false;
  applySquiggleSource(image, "selfie");
}

snapButton.addEventListener("click", takeSelfie);
$("#retakeButton").addEventListener("click", () => showView("selfie"));

/* ---------- premade pictures ---------- */

function rasterizeEmoji(emoji) {
  const tile = document.createElement("canvas");
  tile.width = SOURCE_SIZE;
  tile.height = SOURCE_SIZE;
  const tileCtx = tile.getContext("2d");
  tileCtx.fillStyle = "#fff";
  tileCtx.fillRect(0, 0, SOURCE_SIZE, SOURCE_SIZE);
  tileCtx.font = `${Math.round(SOURCE_SIZE * 0.72)}px sans-serif`;
  tileCtx.textAlign = "center";
  tileCtx.textBaseline = "middle";
  tileCtx.fillText(emoji, SOURCE_SIZE / 2, SOURCE_SIZE / 2 + SOURCE_SIZE * 0.04);
  return tileCtx.getImageData(0, 0, SOURCE_SIZE, SOURCE_SIZE);
}

for (const emoji of PREMADE) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "premade-card";
  button.textContent = emoji;
  button.addEventListener("click", () => applySquiggleSource(rasterizeEmoji(emoji)));
  $("#premadeGrid").appendChild(button);
}

/* ---------- navigation ---------- */

$("#goDraw").addEventListener("click", () => {
  // Freehand mode starts fresh: squiggle strokes have no clear/undo controls.
  if (state.sourceImage) {
    setSquiggleSource(null);
    state.strokes = [];
    state.undoStack = [];
    state.redoStack = [];
    state.activeStroke = null;
  }
  showView("draw");
  updateUi();
});
$("#goSelfie").addEventListener("click", () => showView("selfie"));
$("#goPremade").addEventListener("click", () => showView("premade"));
$("#backFromDraw").addEventListener("click", () => showView("splash"));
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
  $("#adminPassword").value = "";
  $("#adminLock").classList.remove("hidden");
  $("#adminContent").classList.add("hidden");
}

adminButton.addEventListener("click", () => {
  const open = adminPanel.classList.contains("hidden");
  adminPanel.classList.toggle("hidden", !open);
  adminPanel.setAttribute("aria-hidden", String(!open));
  adminButton.setAttribute("aria-expanded", String(open));
  lockAdmin(); // every open starts locked; closing forgets the unlock
  if (open) $("#adminPassword").focus();
});

function unlockAdmin() {
  if ($("#adminPassword").value !== ADMIN_PASSWORD) {
    $("#adminPassword").value = "";
    showToast("Wrong password.", "error");
    return;
  }
  $("#adminLock").classList.add("hidden");
  $("#adminContent").classList.remove("hidden");
}

$("#adminUnlock").addEventListener("click", unlockAdmin);
$("#adminPassword").addEventListener("keydown", (event) => {
  if (event.key === "Enter") unlockAdmin();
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

const DRAWING_AREA_DEFAULTS = [["#workWidth", 120], ["#workHeight", 120], ["#drawFeed", 18000], ["#travelFeed", 30000]];

$("#drawingAreaReset").addEventListener("click", () => {
  for (const [selector, value] of DRAWING_AREA_DEFAULTS) $(selector).value = value;
  $("#drawFeedValue").textContent = `${feeds().draw} mm/min`;
  $("#travelFeedValue").textContent = `${feeds().travel} mm/min`;
  updateUi();
  logLine("APP", "drawing area settings reset to defaults");
});

const selfieDefaultInputs = [
  ["#defLines", "lines"], ["#defFreq", "freq"], ["#defAmp", "amp"],
  ["#defBright", "bright"], ["#defContrast", "contrast"], ["#defMod", "mod"],
];

function populateSelfieDefaults() {
  const preset = getSelfiePreset();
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

window.addEventListener("resize", resizeCanvas);
showView("splash");
resizeCanvas();
updateUi();
logLine("APP", `Small Plotter started (${navigator.userAgent}; page=${window.location.protocol})`);
