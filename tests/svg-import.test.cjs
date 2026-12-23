const test = require('node:test');
const assert = require('node:assert/strict');
const { splitPath, clipPolyline, clipAgainstMask, closeLoop, fitToBed } = require('../svg-import.js');
const { svgFillStrokes } = require('../fill-path.js');

// The app's fill settings (app.js): 480px raster, spacing 10, edge gap
// -0.5, connector cap 4x spacing. Imported fills must work at this
// spacing, not color-plotter's denser marker spacing.
const SIZE = 480, SPACING = 10, EDGE_GAP = -0.5, CONNECT_MAX = 4 * SPACING;
const fill = (mask, alpha = null) =>
  svgFillStrokes(mask, SIZE, SPACING, EDGE_GAP, CONNECT_MAX, null, alpha, 127);
const maskFor = (predicate) =>
  Uint8Array.from({ length: SIZE * SIZE }, (_, i) => +predicate(i % SIZE, Math.floor(i / SIZE)));

test('compound paths track relative endpoints across curves and closing commands', () => {
  assert.deepEqual(splitPath('M10 20 c5 5 10 10 20 30 m5 5 l10 0z m2 3 h4'), [
    'M 10 20 c 5 5 10 10 20 30', 'M 35 55 l 10 0 Z', 'M 37 58 h 4'
  ]);
  assert.deepEqual(splitPath('M1e1,2e1 30,40 M50 60A10 10 0 0 1 70 80'), ['M 10 20 L 30 40', 'M 50 60 A 10 10 0 0 1 70 80']);
  // Packed arc flags: "0110" is flags 0,1 then x=10, not the number 110.
  assert.deepEqual(splitPath('M0 0A10 10 0 0110 10'), ['M 0 0 A 10 10 0 0 1 10 10']);
  assert.deepEqual(splitPath('M0 0a5 5 0 1020 0'), ['M 0 0 a 5 5 0 1 0 20 0']);
  assert.throws(() => splitPath('M 1'), /invalid/);
});

test('clipping keeps crossings, rejects outside paths, and avoids boundary connectors', () => {
  assert.deepEqual(clipPolyline([{x:-1,y:.5},{x:2,y:.5}]), [[{x:0,y:.5},{x:1,y:.5}]]);
  assert.deepEqual(clipPolyline([{x:-1,y:0},{x:-1,y:1}]), []);
  assert.equal(clipPolyline([{x:.2,y:.2},{x:2,y:.2},{x:2,y:.8},{x:.2,y:.8}]).length, 2);
});

test('closeLoop closes open outlines and leaves closed ones alone', () => {
  const open = [{x:0,y:0},{x:1,y:0},{x:1,y:1}];
  const closed = closeLoop(open);
  assert.equal(closed.length, 4);
  assert.deepEqual(closed.at(-1), {x:0,y:0});
  const loop = [...open, {x:0,y:0}];
  assert.equal(closeLoop(loop), loop);
});

// Hidden-line removal clipping (the occluder mask phase 2 builds).
function maskWithRect(x0, y0, x1, y1) {
  const mask = new Uint8Array(SIZE * SIZE);
  for (let py = Math.floor(y0 * SIZE); py < Math.ceil(y1 * SIZE); py++)
    for (let px = Math.floor(x0 * SIZE); px < Math.ceil(x1 * SIZE); px++)
      mask[py * SIZE + px] = 1;
  return mask;
}
const px = 1 / SIZE;
const near = (a, b) => Math.abs(a - b) <= px;

test('a line clear of the occluder comes back as one piece, endpoints kept', () => {
  const out = clipAgainstMask([{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.1 }], maskWithRect(0.6, 0.6, 0.9, 0.9));
  assert.equal(out.length, 1);
  assert.ok(near(out[0][0].x, 0.1));
  assert.ok(near(out[0].at(-1).x, 0.4));
});

test('a line fully inside the occluder is removed', () => {
  assert.deepEqual(clipAgainstMask([{ x: 0.3, y: 0.5 }, { x: 0.7, y: 0.5 }], maskWithRect(0.2, 0.2, 0.8, 0.8)), []);
});

test('a line crossing the occluder is split into the visible ends', () => {
  const out = clipAgainstMask([{ x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }], maskWithRect(0.4, 0.4, 0.6, 0.6));
  assert.equal(out.length, 2);
  assert.ok(out[0].at(-1).x > 0.39 && out[0].at(-1).x < 0.41);
  assert.ok(out[1][0].x > 0.59 && out[1][0].x < 0.61);
});

test('a long sparse segment with a hidden middle is split (subdivision)', () => {
  const out = clipAgainstMask([{ x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }], maskWithRect(0.45, 0.45, 0.55, 0.55));
  assert.equal(out.length, 2);
});

// fitToBed: plotPoint maps normalized coords to mm the way app.js does.
const sizeOf = (strokes, w, h) => {
  const pts = strokes.flat().map((p) => ({ x: p.x * w, y: p.y * h }));
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys), minY: Math.min(...ys) };
};
const close = (a, b) => Math.abs(a - b) < 1e-9;

test('a square design stays square on a rectangular bed', () => {
  const square = [[{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]];
  const { w, h, minY } = sizeOf(fitToBed(square, 118, 140), 118, 140);
  assert.ok(close(w, 118) && close(h, 118) && close(minY, 11));
});

test('wide and tall designs keep aspect and fill the limiting dimension', () => {
  const wide = [[{ x: 0, y: 0.25 }, { x: 1, y: 0.25 }, { x: 1, y: 0.75 }, { x: 0, y: 0.75 }]];
  const wideSize = sizeOf(fitToBed(wide, 118, 140), 118, 140);
  assert.ok(close(wideSize.w, 118) && close(wideSize.w / wideSize.h, 2));
  const tall = [[{ x: 0.25, y: 0 }, { x: 0.75, y: 0 }, { x: 0.75, y: 1 }, { x: 0.25, y: 1 }]];
  const tallSize = sizeOf(fitToBed(tall, 118, 140), 118, 140);
  assert.ok(close(tallSize.h, 140) && close(tallSize.w, 70));
});

test('a square bed is a no-op and stroke props survive the fit', () => {
  const stroke = [{ x: 0.2, y: 0.3 }, { x: 0.8, y: 0.7 }];
  stroke.shape = true; stroke.group = 'import-test';
  const out = fitToBed([stroke], 118, 118);
  assert.deepEqual(out, [stroke]);
  assert.equal(out[0].group, 'import-test');
});

// Fill behaviour at the app's spacing.
test('a solid area hatches as connected strokes and reports hasSolid', () => {
  const mask = maskFor((x, y) => x >= 48 && x < 432 && y >= 48 && y < 432);
  const strokes = fill(mask);
  assert.equal(strokes.hasSolid, true);
  assert.ok(strokes.length >= 1 && strokes.length <= 4, `expected a connected hatch, got ${strokes.length} strokes`);
  assert.ok(strokes.every((s) => s.shape));
});

test('a narrow traced ring thins to one centerline loop, not hatch', () => {
  // 3px-wide ring, like a bitmap tracer's filled outline.
  const mask = maskFor((x, y) =>
    x >= 50 && x < 250 && y >= 50 && y < 250 && !(x >= 53 && x < 247 && y >= 53 && y < 247));
  const strokes = fill(mask);
  assert.equal(strokes.hasSolid, false);
  assert.equal(strokes.length, 1);
  assert.ok(strokes[0].length < 20);
});

test('a 5px-wide bar is a filled area at this spacing, not discarded', () => {
  const mask = maskFor((x, y) => x >= 48 && x < 53 && y >= 48 && y < 432);
  const strokes = fill(mask);
  assert.equal(strokes.hasSolid, true);
  assert.ok(strokes.length >= 1);
  assert.ok(strokes.every((s) => s.every((pt) => pt.x >= 0.09 && pt.x <= 0.12)));
});

test('a hole in a solid fill stays empty', () => {
  const mask = maskFor((x, y) =>
    x >= 48 && x < 432 && y >= 48 && y < 432 && !(x >= 168 && x < 312 && y >= 168 && y < 312));
  const strokes = fill(mask);
  for (const stroke of strokes) {
    for (let i = 1; i < stroke.length; i++) {
      const a = stroke[i - 1], b = stroke[i];
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) * 960));
      for (let j = 0; j <= steps; j++) {
        const x = a.x + (b.x - a.x) * j / steps, y = a.y + (b.y - a.y) * j / steps;
        assert.ok(!(x > 0.355 && x < 0.645 && y > 0.355 && y < 0.645),
          `hatch entered the hole at ${x},${y}`);
      }
    }
  }
});
