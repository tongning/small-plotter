
/* Monochrome SVG geometry conversion, ported from color-plotter's
   importer with the color matching removed: every visible shape plots
   in the one pen, whatever color the file used. The one color that
   still matters is white fill, which is paper (see importSvg). No
   network or third-party runtime. */
(() => {
  const SIZE = 480;

  let splitSeq = 0;
  // Pieces cut from one outline share a split id: the gap between them is
  // occluded or off the bed, so the G-code must lift instead of drawing a
  // no-lift link across it. The "hlr-" prefix keeps these ids distinct
  // from the bed-clip and eraser ids the app mints.
  function tagSplitPieces(pieces) {
    if (pieces.length < 2) return;
    const id = `hlr-${++splitSeq}`;
    for (const piece of pieces) {
      if (!piece.splitIds) piece.splitIds = [];
      piece.splitIds.push(id);
    }
  }

  // Keep compound-path moves separate, including relative moves following a close.
  // Otherwise getPointAtLength would draw a connector between independent paths.
  function splitPath(data) {
    const counts = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7 };
    let i = 0, command = "", x = 0, y = 0, sx = 0, sy = 0, part = "";
    const parts = [];
    const skipSeparators = () => { while (i < data.length && /[\s,]/.test(data[i])) i++; };
    const hasNumber = () => { skipSeparators(); return i < data.length && /[-+.\d]/.test(data[i]); };
    // Arc flags are single characters and may be packed against the
    // following coordinate ("A10 10 0 0110 10" is flags 0,1 then x=10),
    // which a plain number tokenizer misreads. Read them as flags.
    function readNumber(flag) {
      skipSeparators();
      if (flag) {
        if (data[i] === "0" || data[i] === "1") return Number(data[i++]);
        throw new Error("The SVG contains invalid path data.");
      }
      const match = /^[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/.exec(data.slice(i));
      if (!match) throw new Error("The SVG contains invalid path data.");
      i += match[0].length;
      return Number(match[0]);
    }
    while (true) {
      skipSeparators();
      if (i >= data.length) break;
      if (/[a-z]/i.test(data[i])) command = data[i++];
      if (!command) throw new Error("The SVG contains invalid path data.");
      const upper = command.toUpperCase();
      const relative = command !== upper;
      if (upper === "Z") {
        part += " Z"; x = sx; y = sy; command = "";
        continue;
      }
      const count = counts[upper];
      if (!count) throw new Error("The SVG contains invalid path data.");
      const values = [];
      for (let k = 0; k < count; k++) values.push(readNumber(upper === "A" && (k === 3 || k === 4)));
      if (values.some((v) => !Number.isFinite(v))) throw new Error("The SVG contains invalid path coordinates.");
      if (upper === "H") x = values[0] + (relative ? x : 0);
      else if (upper === "V") y = values[0] + (relative ? y : 0);
      else {
        x = values[count - 2] + (relative ? x : 0);
        y = values[count - 1] + (relative ? y : 0);
      }
      if (upper === "M") {
        if (part) parts.push(part);
        part = `M ${x} ${y}`; sx = x; sy = y;
        command = relative ? "l" : "L";
      } else {
        if (!part) throw new Error("SVG paths must start with a move.");
        part += ` ${command} ${values.join(" ")}`;
      }
    }
    if (part) parts.push(part);
    return parts;
  }

  function clipPolyline(points) {
    const pieces = [];
    let piece = [];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const dx = b.x - a.x, dy = b.y - a.y;
      let lo = 0, hi = 1, outside = false;
      for (const [p, q] of [[-dx, a.x], [dx, 1 - a.x], [-dy, a.y], [dy, 1 - a.y]]) {
        if (p === 0) { if (q < 0) outside = true; continue; }
        const t = q / p;
        if (p < 0) lo = Math.max(lo, t); else hi = Math.min(hi, t);
      }
      if (outside || lo > hi) { if (piece.length > 1) pieces.push(piece); piece = []; continue; }
      const start = { x: a.x + lo * dx, y: a.y + lo * dy };
      const end = { x: a.x + hi * dx, y: a.y + hi * dy };
      const last = piece.at(-1);
      if (last && Math.hypot(last.x - start.x, last.y - start.y) > 1e-7) {
        if (piece.length > 1) pieces.push(piece);
        piece = [];
      }
      if (!piece.length) piece.push(start);
      piece.push(end);
      if (hi < 1) { pieces.push(piece); piece = []; }
    }
    if (piece.length > 1) pieces.push(piece);
    return pieces;
  }

  // Hidden-line removal: clip a polyline against an occluder mask
  // (Uint8Array SIZE*SIZE, 1 = hidden behind an opaque fill drawn later).
  // Points are normalized 0..1. Subdivides long segments to ~1px so a
  // hidden middle isn't missed, classifies each sub-segment by its
  // midpoint, and returns the visible runs (each >= 2 points).
  function clipAgainstMask(points, mask) {
    if (points.length < 2) return [];
    const pieces = [];
    let piece = [];
    const step = 1 / SIZE;
    function inside(x, y) {
      const px = Math.min(SIZE - 1, Math.max(0, Math.floor(x * SIZE)));
      const py = Math.min(SIZE - 1, Math.max(0, Math.floor(y * SIZE)));
      return mask[py * SIZE + px] === 1;
    }
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const dx = b.x - a.x, dy = b.y - a.y;
      const n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / step));
      for (let j = 0; j < n; j++) {
        const t0 = j / n, t1 = (j + 1) / n;
        const x0 = a.x + dx * t0, y0 = a.y + dy * t0;
        const x1 = a.x + dx * t1, y1 = a.y + dy * t1;
        if (inside((x0 + x1) / 2, (y0 + y1) / 2)) {
          if (piece.length > 1) pieces.push(piece);
          piece = [];
        } else {
          if (!piece.length) piece.push({ x: x0, y: y0 });
          piece.push({ x: x1, y: y1 });
        }
      }
    }
    if (piece.length > 1) pieces.push(piece);
    return pieces;
  }

  // A fill's outline is a loop; sampled open paths (polyline, or a path
  // whose close is only implicit in the fill) need their closing edge
  // added so the perimeter draws complete. Closed loops pass through
  // unchanged. Returns a new array only when a point is added.
  function closeLoop(points) {
    if (points.length < 3) return points;
    const first = points[0], last = points[points.length - 1];
    if (Math.hypot(first.x - last.x, first.y - last.y) <= 1e-6) return points;
    return [...points, first];
  }

  // Yield to the UI thread so a big import stays responsive (and a progress
  // callback can paint). setTimeout(0) works in every browser the app runs
  // in, including file://, where a Worker-based import is not an option
  // anyway: import needs DOMParser, getComputedStyle, getTotalLength and a
  // canvas, none of which exist in a worker.
  const yieldUi = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function importSvg(text, fillStrokes, onProgress) {
    const report = (done, total, label) => { if (onProgress) onProgress(done, total, label); };
    // Yield at most every ~8ms of work: a yield per element would cost
    // more in timer overhead than the element itself on a 20k-dot file.
    let lastYield = 0;
    const maybeYield = async () => {
      const now = Date.now();
      if (now - lastYield >= 8) { lastYield = now; await yieldUi(); }
    };
    const parsed = new DOMParser().parseFromString(text, "image/svg+xml");
    let source = parsed.documentElement;
    if (!source || source.localName !== "svg" || parsed.querySelector("parsererror")) {
      // Salvage near-SVGs instead of rejecting them: an HTML page with an
      // inline <svg> (a common mis-download), or a bare fragment of SVG
      // elements with no root. The same whitelist copy below still
      // decides what is allowed into the isolated frame.
      const inline = new DOMParser().parseFromString(text, "text/html").querySelector("svg");
      if (inline) {
        source = inline;
      } else {
        const fragment = text.replace(/^\s*<\?xml[\s\S]*?\?>/, "").replace(/^\s*<!DOCTYPE[^>]*>/i, "");
        const wrapped = new DOMParser().parseFromString(
          `<svg xmlns="http://www.w3.org/2000/svg">${fragment}</svg>`, "image/svg+xml");
        if (wrapped.querySelector("parsererror") || !wrapped.documentElement.children.length) {
          throw new Error("This file is not a valid SVG.");
        }
        source = wrapped.documentElement;
      }
    }

    // Isolate SVG CSS from the app. Imported scripts/events/links are never copied;
    // CSP also blocks external styles, images, fonts and other resource requests.
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-same-origin");
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;left:-10000px;top:0;width:480px;height:480px;border:0;visibility:hidden";
    const ready = new Promise((resolve, reject) => {
      frame.onload = resolve;
      setTimeout(() => reject(new Error("Could not start the SVG importer.")), 10000);
    });
    frame.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>html,body{margin:0;width:480px;height:480px}svg{display:block}</style><body></body>';
    document.body.append(frame);
    try {
      await ready;
      const doc = frame.contentDocument;
      const allowed = new Set(["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "style", "defs", "title", "desc"]);
      const attributes = new Set(["id", "class", "style", "d", "points", "x", "y", "x1", "y1", "x2", "y2", "width", "height", "rx", "ry", "r", "cx", "cy", "viewBox", "preserveAspectRatio", "transform", "transform-origin", "fill", "stroke", "stroke-width", "fill-rule", "color", "display", "visibility", "opacity", "fill-opacity", "stroke-opacity", "clip-path", "mask", "filter", "stroke-dasharray", "marker", "marker-start", "marker-mid", "marker-end"]);
      // Unsupported content degrades, it does not reject the file: text
      // labels, editor junk (Inkscape's <sodipodi:namedview>, NextDraw's
      // <plotdata>, ...), images and other unknown elements are skipped,
      // gradients/patterns flatten to a representative solid colour,
      // dashes plot solid, markers/clips/masks/filters are dropped, and
      // one invalid path no longer sinks the rest. Everything dropped or
      // approximated is counted in `skipped`, which rides on the returned
      // strokes so the import toast can say what happened. Only a file
      // with nothing plottable at all still errors.
      const skipped = { text: 0, elements: {}, paint: 0, paintDropped: 0, dashes: 0, markers: 0, effects: 0, invalidPaths: 0 };
      const countElement = (name) => { skipped.elements[name] = (skipped.elements[name] || 0) + 1; };
      const noPathsError = () => {
        const bits = [];
        if (skipped.text) bits.push(`${skipped.text} text label${skipped.text === 1 ? "" : "s"}`);
        const elementCount = Object.values(skipped.elements).reduce((sum, count) => sum + count, 0);
        if (elementCount) bits.push(`${elementCount} unsupported element${elementCount === 1 ? "" : "s"}`);
        return new Error(`This SVG has no visible, supported paths to plot${bits.length ? ` (ignored ${bits.join(", ")})` : ""}.`);
      };
      // Index the source by id so <use> references can be expanded and
      // gradient/pattern paint servers resolved, without copying defs
      // (or anything executable) into the isolated frame.
      const byId = new Map();
      for (const node of source.querySelectorAll("[id]")) if (!byId.has(node.id)) byId.set(node.id, node);
      const hrefOf = (node) => node.getAttribute("href") || node.getAttribute("xlink:href") || "";
      function copyAttrs(node, result) {
        for (const attr of node.attributes) if (attributes.has(attr.name)) result.setAttribute(attr.name, attr.value);
      }
      function copy(node, inDefs = false, useChain = new Set(), depth = 0) {
        const name = node.localName;
        if (depth > 1000) { countElement(name); return null; }
        if (name === "text") { if (!inDefs) skipped.text++; return null; }
        if (name === "script" || name === "metadata") return null;
        if (inDefs && name !== "style") return null;
        if (name === "use") return expandUse(node, useChain, depth);
        // <a> and <switch> are transparent containers: keep their
        // children (and inherited paint/transform) as a plain group.
        if (allowed.has(name) || name === "a" || name === "switch") {
          const result = doc.createElementNS("http://www.w3.org/2000/svg", allowed.has(name) ? name : "g");
          copyAttrs(node, result);
          if (name === "style") result.textContent = node.textContent;
          else for (const child of node.children) {
            const clean = copy(child, inDefs || name === "defs", useChain, depth + 1);
            if (clean) result.append(clean);
          }
          return result;
        }
        countElement(name);
        return null;
      }
      // Expand <use href="#id"> by cloning the referenced element (which
      // usually lives in defs) under a group carrying the use's own
      // transform, x/y offset and inherited paint. Symbols get their
      // viewBox fitted into the use's width/height. External references
      // and reference cycles are skipped and counted.
      function expandUse(node, useChain, depth = 0) {
        const href = hrefOf(node);
        const id = href.startsWith("#") ? href.slice(1) : null;
        const target = id ? byId.get(id) : null;
        if (!target || useChain.has(id) || useChain.size > 20 ||
            ["style", "defs", "title", "desc", "script", "metadata"].includes(target.localName)) {
          countElement("use");
          return null;
        }
        if (target.localName === "text") { skipped.text++; return null; }
        const chain = new Set(useChain); chain.add(id);
        const wrapper = doc.createElementNS("http://www.w3.org/2000/svg", "g");
        copyAttrs(node, wrapper);
        const x = parseFloat(node.getAttribute("x")) || 0;
        const y = parseFloat(node.getAttribute("y")) || 0;
        const own = node.getAttribute("transform");
        let transform = `${own ? `${own} ` : ""}translate(${x} ${y})`;
        let children;
        if (target.localName === "symbol" || target.localName === "svg") {
          const vb = (target.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
          if (vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0) {
            const w = parseFloat(node.getAttribute("width")) || vb[2];
            const h = parseFloat(node.getAttribute("height")) || vb[3];
            const par = target.getAttribute("preserveAspectRatio") || "";
            let sx = w / vb[2], sy = h / vb[3], ox = 0, oy = 0;
            if (!par.startsWith("none")) {
              const s = par.includes("slice") ? Math.max(sx, sy) : Math.min(sx, sy);
              ox = (w - vb[2] * s) / 2; oy = (h - vb[3] * s) / 2; sx = sy = s;
            }
            transform += ` translate(${ox} ${oy}) scale(${sx} ${sy}) translate(${-vb[0]} ${-vb[1]})`;
          }
          children = [...target.children].map((child) => copy(child, false, chain, depth + 1)).filter(Boolean);
        } else {
          const clone = copy(target, false, chain, depth + 1);
          children = clone ? [clone] : [];
        }
        if (!children.length) { countElement("use"); return null; }
        wrapper.setAttribute("transform", transform);
        wrapper.append(...children);
        return wrapper;
      }
      const svg = copy(source);
      svg.setAttribute("width", SIZE); svg.setAttribute("height", SIZE);
      svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
      svg.style.setProperty("width", `${SIZE}px`, "important");
      svg.style.setProperty("height", `${SIZE}px`, "important");
      doc.body.append(svg);
      // A missing or invalid viewBox falls back to the declared
      // width/height, then to the artwork's own bounding box, instead of
      // rejecting the file.
      const declared = (svg.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
      if (!(declared.length === 4 && declared.every(Number.isFinite) && declared[2] > 0 && declared[3] > 0)) {
        let box = null;
        const width = source.width && source.width.baseVal, height = source.height && source.height.baseVal;
        if (width && height && width.value > 0 && height.value > 0 && width.unitType !== 2 && height.unitType !== 2) {
          box = [0, 0, width.value, height.value];
        } else {
          try {
            const bb = svg.getBBox();
            if (bb.width > 0 || bb.height > 0) {
              const pad = Math.max(bb.width, bb.height) * 0.01 || 1;
              box = [bb.x - (bb.width ? 0 : pad / 2), bb.y - (bb.height ? 0 : pad / 2), bb.width || pad, bb.height || pad];
            }
          } catch { /* no measurable artwork; handled below */ }
        }
        if (!box) throw noPathsError();
        svg.setAttribute("viewBox", box.join(" "));
      }
      const raster = document.createElement("canvas"); raster.width = raster.height = SIZE;
      const context = raster.getContext("2d", { willReadFrequently: true });
      function solidColor(value) {
        context.clearRect(0, 0, SIZE, SIZE);
        context.fillStyle = "#fff"; context.fillRect(0, 0, 1, 1);
        context.fillStyle = value; context.fillRect(0, 0, 1, 1);
        const rgb = context.getImageData(0, 0, 1, 1).data;
        return `#${[...rgb].slice(0, 3).map((v) => v.toString(16).padStart(2, "0")).join("")}`;
      }
      // A gradient flattens to the average of its stop colours and a
      // pattern to the first solid colour inside it. The colour itself
      // is discarded (one pen plots everything); it is kept only so a
      // white fill can be told from an inked one in phase 2.
      // Unresolvable paint (external or missing reference) drops just
      // that fill/stroke.
      function paintServerColor(id, seen = new Set()) {
        const node = byId.get(id);
        if (!node || seen.has(id) || seen.size > 20) return null;
        seen.add(id);
        if (node.localName === "linearGradient" || node.localName === "radialGradient") {
          const stops = [...node.children].filter((child) => child.localName === "stop");
          if (!stops.length && hrefOf(node).startsWith("#")) return paintServerColor(hrefOf(node).slice(1), seen);
          const colors = stops.map((stop) => {
            const match = (stop.getAttribute("style") || "").match(/stop-color\s*:\s*([^;]+)/i);
            return solidColor((match ? match[1] : stop.getAttribute("stop-color") || "#000").trim());
          });
          if (!colors.length) return null;
          const average = [0, 1, 2].map((i) =>
            Math.round(colors.reduce((sum, c) => sum + parseInt(c.slice(1 + i * 2, 3 + i * 2), 16), 0) / colors.length));
          return `#${average.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
        }
        if (node.localName === "pattern") {
          for (const element of node.querySelectorAll("path,rect,circle,ellipse,line,polyline,polygon")) {
            for (const prop of ["fill", "stroke"]) {
              const match = (element.getAttribute("style") || "").match(new RegExp(`${prop}\\s*:\\s*([^;]+)`, "i"));
              const value = (match ? match[1] : element.getAttribute(prop) || "").trim();
              if (value && value !== "none" && !/url\(/i.test(value)) return solidColor(value);
            }
          }
        }
        return null;
      }
      function paintOf(value, opacity) {
        if (!value || value === "none" || opacity <= 0) return null;
        const url = value.match(/url\(\s*["']?#([^"')]+)["']?\s*\)/i);
        if (url) {
          const resolved = paintServerColor(url[1]);
          if (resolved) { skipped.paint++; return resolved; }
          const fallback = value.replace(/url\([^)]*\)/i, "").trim();
          if (fallback && fallback !== "none") { skipped.paint++; return solidColor(fallback); }
          skipped.paintDropped++;
          return null;
        }
        if (/url\(/i.test(value)) { skipped.paintDropped++; return null; }
        return solidColor(value);
      }
      // Phase 1: collect every element's outlines, fill and stroke in
      // document order. Nothing is plotted yet.
      const elements = [...svg.querySelectorAll("path,rect,circle,ellipse,line,polyline,polygon")];
      const items = [];
      const effectNodes = new Set();
      let elementIndex = 0;
      for (const element of elements) {
        elementIndex++;
        await maybeYield();
        report(elementIndex, elements.length, "Reading paths");
        if (element.closest("defs")) continue;
        const style = frame.contentWindow.getComputedStyle(element);
        let opacity = 1, hidden = false;
        const effectsHere = [];
        for (let ancestor = element; ancestor && ancestor !== doc.body; ancestor = ancestor.parentElement) {
          const computed = frame.contentWindow.getComputedStyle(ancestor);
          opacity *= Number(computed.opacity);
          if (computed.display === "none") hidden = true;
          if ([computed.clipPath, computed.maskImage, computed.filter].some((v) => v && v !== "none")) effectsHere.push(ancestor);
        }
        if (hidden || opacity === 0 || style.visibility !== "visible") continue;
        // Clips, masks and filters are ignored (the shape plots
        // unclipped/unfiltered), dashes plot solid and arrow markers
        // drop; all counted for the import toast.
        for (const node of effectsHere) if (!effectNodes.has(node)) { effectNodes.add(node); skipped.effects++; }
        const dash = style.strokeDasharray;
        if (dash && dash !== "none" && dash.split(/[\s,]+/).some((v) => parseFloat(v) > 0)) skipped.dashes++;
        if ([style.markerStart, style.markerMid, style.markerEnd].some((v) => v && v !== "none")) skipped.markers++;
        // Read paints at their raw (fully opaque) value, not blended
        // over white: a fill-opacity below 1 is a preview rendering
        // hint, and blending would turn a semi-transparent white fill
        // into a grey that then hatches. Fully transparent fills and
        // strokes are still skipped.
        const fillOpacity = opacity * Number(style.fillOpacity);
        const fill = element.localName === "line" || fillOpacity <= 0 ? null : paintOf(style.fill, 1);
        const strokeOpacity = opacity * Number(style.strokeOpacity);
        const stroke = parseFloat(style.strokeWidth) > 0 && strokeOpacity > 0 ? paintOf(style.stroke, 1) : null;
        if (!fill && !stroke) continue;
        const matrix = element.getCTM();
        if (!matrix) continue;
        const scale = Math.max(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
        const original = element.getAttribute("d");
        let parts;
        try {
          parts = element.localName === "path" ? splitPath(original || "") : [null];
        } catch {
          skipped.invalidPaths++;
          continue;
        }
        const outlines = [];
        try {
          for (const part of parts) {
            try {
              if (part !== null) element.setAttribute("d", part);
              const length = element.getTotalLength();
              if (!Number.isFinite(length) || length <= 0) continue;
              // One sample per unit (0.25mm) is far finer than the pen
              // can show, and getPointAtLength is the slowest call in the
              // import — a 20k-point TSP path is ~12,000 units long. Long
              // paths sample every 2.5 units (0.6mm, still well under pen
              // width); short paths keep the fine step.
              const rawSteps = Math.ceil(length * scale);
              // Cap the samples per subpath: past ~200k points the pen
              // cannot show the extra detail, but the tab can run out of
              // memory trying. Coarser sampling beats a dead import.
              const step = Math.max(rawSteps > 6000 ? 2.5 : 1, rawSteps / 200000);
              const steps = Math.max(1, Math.ceil(rawSteps / step));
              const points = [];
              for (let i = 0; i <= steps; i++) {
                const p = element.getPointAtLength(length * i / steps).matrixTransform(matrix);
                if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error("SVG has invalid transformed coordinates.");
                points.push({ x: p.x / SIZE, y: p.y / SIZE });
                if (i % 2048 === 2047) await maybeYield();
              }
              outlines.push(points);
            } catch {
              skipped.invalidPaths++;
            }
          }
        } finally { if (original !== null) element.setAttribute("d", original); }
        if (outlines.length) items.push({ outlines, fill, stroke, fillRule: style.fillRule, fillOpacity });
      }
      // Phase 2: hidden-line removal. Walk the elements in reverse
      // (painter's algorithm): keep a running union of the opaque fill
      // masks from later-painted elements, and clip each earlier stroke
      // (and each earlier fill's hatch and outline) against it, so lines
      // behind a solid fill are never plotted. A fill's own outline is
      // clipped only by later fills, never by its own fill, because the
      // mask is added to the occluder after the element's own strokes
      // are done. White is paper, not ink: an opaque white fill occludes
      // but is never hatched, so a white background rect stays blank.
      // Only opaque fills (fill-opacity >= 0.9) occlude; semi-transparent
      // fills don't hide what's behind them.
      const occluder = new Uint8Array(SIZE * SIZE);
      let hasOccluder = false;
      const ordered = new Array(items.length);
      for (let idx = items.length - 1; idx >= 0; idx--) {
        await maybeYield();
        report(items.length - idx, items.length, "Removing hidden lines");
        const item = items[idx];
        const out = [];
        function addToOut(points) {
          if (points.length < 2) return;
          points.shape = true;
          out.push(points);
        }
        let mask = null, area = 0;
        if (item.fill) {
          context.clearRect(0, 0, SIZE, SIZE); context.beginPath();
          for (const points of item.outlines) {
            context.moveTo(points[0].x * SIZE, points[0].y * SIZE);
            for (let i = 1; i < points.length; i++) {
              const b = points[i];
              context.lineTo(b.x * SIZE, b.y * SIZE);
            }
            context.closePath();
          }
          context.fillStyle = "#000"; context.fill(item.fillRule === "evenodd" ? "evenodd" : "nonzero");
          const data = context.getImageData(0, 0, SIZE, SIZE).data;
          mask = new Uint8Array(SIZE * SIZE);
          // Keep the anti-aliased coverage alongside the binary mask: the
          // raster hatch uses it for sub-pixel run endpoints, the same
          // smoothed fill the canvas fill tool produces.
          const alpha = new Uint8Array(SIZE * SIZE);
          for (let i = 0; i < mask.length; i++) {
            const inside = data[i * 4 + 3] > 127;
            mask[i] = inside ? 1 : 0;
            alpha[i] = data[i * 4 + 3];
            if (inside) area++;
          }
          // Plot solid areas as connected fills and narrow traced ink as
          // centerlines. White is paper: never hatched.
          if (area > 0 && item.fill !== "#ffffff") {
            // The mask is thresholded at 127, so the fill's sub-pixel
            // boundary is 127 too — passing 32 would put the run
            // endpoints ~0.4px past the true edge, outside the outline.
            let hatched;
            try {
              hatched = fillStrokes(mask, item.outlines, alpha, 127);
            } catch {
              // A fill the hatcher chokes on still plots as its outline.
              hatched = []; hatched.hasSolid = true; skipped.invalidPaths++;
            }
            for (const path of hatched) {
              const pieces = hasOccluder ? clipAgainstMask(path, occluder) : [path];
              tagSplitPieces(pieces);
              for (const piece of pieces) addToOut(piece);
            }
            // A fill's outer perimeter gives the fill its form: without
            // it the hatch ends ragged at the edge and the shape reads
            // as a blob. Draw the outline after the hatch, clipped
            // against later fills like any
            // other stroke. Only when the element has no stroke of its
            // own (a stroked shape already draws its perimeter), and
            // only when the fill was actually hatched: narrow ribbons
            // reduce to a centerline that already is their form, and an
            // extra perimeter there would just double the ink. White
            // fills get no outline either — they are blank paper.
            if (!item.stroke && hatched.hasSolid) {
              for (const points of item.outlines) {
                const pieces = [];
                for (const piece of clipPolyline(closeLoop(points))) {
                  if (hasOccluder) pieces.push(...clipAgainstMask(piece, occluder));
                  else pieces.push(piece);
                }
                tagSplitPieces(pieces);
                for (const piece of pieces) addToOut(piece);
              }
            }
          }
        }
        if (item.stroke) {
          for (const points of item.outlines) {
            const pieces = [];
            for (const piece of clipPolyline(points)) {
              if (hasOccluder) pieces.push(...clipAgainstMask(piece, occluder));
              else pieces.push(piece);
            }
            tagSplitPieces(pieces);
            for (const piece of pieces) addToOut(piece);
          }
        }
        if (mask && area > 0 && item.fillOpacity >= 0.9) {
          for (let i = 0; i < mask.length; i++) occluder[i] |= mask[i];
          hasOccluder = true;
        }
        ordered[idx] = out;
      }
      const strokes = [];
      for (const out of ordered) strokes.push(...out);
      if (!strokes.length) throw noPathsError();
      strokes.skipped = skipped;
      strokes.skippedText = skipped.text;
      return strokes;
    } finally { frame.remove(); }
  }

  // Imported SVGs arrive normalized to a square (0..1 in both axes), but the
  // bed is not necessarily square. Mapping x -> bed width and y -> bed height
  // then stretches the artwork whenever the bed is rectangular: a square
  // design on the 118x140 bed plotted 118 wide x 140 tall. Fit the
  // artwork's bounding box into the bed preserving its aspect ratio,
  // centred, so a square design stays square and a wide or tall one fills
  // the bed's limiting dimension. On a square bed this is a no-op for
  // artwork that already fills its viewBox.
  function fitToBed(strokes, bedWidth, bedHeight) {
    if (!(bedWidth > 0 && bedHeight > 0)) return strokes;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const stroke of strokes) {
      for (const point of stroke) {
        if (point.x < minX) minX = point.x;
        if (point.x > maxX) maxX = point.x;
        if (point.y < minY) minY = point.y;
        if (point.y > maxY) maxY = point.y;
      }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return strokes;
    const dw = maxX - minX, dh = maxY - minY;
    if (dw <= 0 || dh <= 0) return strokes;
    // The artwork's true aspect is dw/dh (the normalized space is uniform).
    const aspect = dw / dh;
    let plottedW, plottedH;
    if (aspect >= bedWidth / bedHeight) { plottedW = bedWidth; plottedH = bedWidth / aspect; }
    else { plottedH = bedHeight; plottedW = bedHeight * aspect; }
    const sx = plottedW / (dw * bedWidth);
    const sy = plottedH / (dh * bedHeight);
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    for (const stroke of strokes) {
      for (const point of stroke) {
        point.x = (point.x - cx) * sx + 0.5;
        point.y = (point.y - cy) * sy + 0.5;
      }
    }
    return strokes;
  }

  const api = { splitPath, clipPolyline, clipAgainstMask, closeLoop, importSvg, fitToBed };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else window.PlotterSvg = api;
})();
