// Reads the text in a photo, on the person's own phone or computer. Runs in the background
// (a "worker"), so the page stays smooth. Photos never leave the device.
//
// 1. flatten: straighten the photo        2. findText: find where the text lines are
// 3. readLine: turn each line into letters
import * as ort from "./vendor/ort.wasm.min.mjs";
import {commonWords, hasIngredients, useWords} from "./checker.js";

const words = fetch(new URL("data/words.json", import.meta.url)).then(r => r.json()).then(useWords);

ort.env.wasm.wasmPaths = new URL("./vendor/", import.meta.url).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

const READ_SIZE = 2400;             // letters are read from a sharp image
const FAST = 960;                   // finding the text works on a smaller, faster one
const MODELS = {ko: "korean5", latin: "latin", ru: "cyrillic", ja: "cjk", zh: "cjk"};
const loaded = new Map();

async function download(path, report) {
  const r = await fetch(new URL(path, import.meta.url));
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  const size = +r.headers.get("content-length") || 0, reader = r.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (size) report(Math.min(1, got / size));
  }
  const all = new Uint8Array(got);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}

function model(name, report = () => {}) {
  if (!loaded.has(name)) {
    const job = (async () => {
      const [bytes, info] = await Promise.all([download(`models/${name}.onnx`, report),
        name === "find" ? null : fetch(new URL(`models/${name}.json`, import.meta.url)).then(r => r.json())]);
      const session = await ort.InferenceSession.create(bytes, {executionProviders: ["wasm"]});
      return {session, chars: info && [...(typeof info.chars === "string" ? info.chars : info.chars)]};
    })();
    job.catch(() => loaded.delete(name)); // try again next time, for example after losing the internet
    loaded.set(name, job);
  }
  return loaded.get(name);
}

async function getReady(kind, id) {
  const share = [0, 0];
  const step = i => p => { share[i] = p; postMessage({id, progress: (share[0] + share[1]) / 2}); };
  return Promise.all([model("find", step(0)), model(MODELS[kind], step(1))]);
}

// ---------- 1. Straighten the photo ----------

function draw(source, w, h, sx = 0, sy = 0, sw = source.width, sh = source.height) {
  const c = new OffscreenCanvas(w, h), g = c.getContext("2d", {willReadFrequently: true});
  g.imageSmoothingQuality = "high";
  g.drawImage(source, sx, sy, sw, sh, 0, 0, w, h);
  return c;
}
const pixels = c => c.getContext("2d").getImageData(0, 0, c.width, c.height).data;

// Small image where only the strokes of letters are bright: dark print on a light pack, or
// light print on a dark can.
function inkOf(canvas, size) {
  const k = size / Math.max(canvas.width, canvas.height);
  const w = Math.round(canvas.width * k), h = Math.round(canvas.height * k), p = pixels(draw(canvas, w, h));
  const gray = new Float32Array(w * h);
  for (let i = 0; i < gray.length; i++) gray[i] = .299 * p[i * 4] + .587 * p[i * 4 + 1] + .114 * p[i * 4 + 2];
  const sweep = (a, pick) => { // brightest (or darkest) pixel in a 9 x 9 square
    const one = (src, along, across, n, m) => {
      const out = new Float32Array(src.length);
      for (let y = 0; y < m; y++) for (let x = 0; x < n; x++) {
        let v = src[y * across + x * along];
        for (let d = Math.max(0, x - 4); d <= Math.min(n - 1, x + 4); d++) v = pick(v, src[y * across + d * along]);
        out[y * across + x * along] = v;
      }
      return out;
    };
    return one(one(a, 1, w, w, h), w, 1, h, w);
  };
  const closed = sweep(sweep(gray, Math.max), Math.min), opened = sweep(sweep(gray, Math.min), Math.max);
  for (let i = 0; i < gray.length; i++) gray[i] = Math.max(closed[i] - gray[i], gray[i] - opened[i]);
  return {ink: gray, w, h};
}

// High when text rows are level after turning the patch by `angle` degrees.
function rowScore({ink, w}, x0, y0, pw, ph, angle) {
  const a = angle * Math.PI / 180, s = Math.sin(a), c = Math.cos(a), rows = new Float64Array(ph + 2);
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const v = ink[(y0 + y) * w + x0 + x];
    if (v < 2) continue;
    const r = -s * (x - pw / 2) + c * (y - ph / 2) + ph / 2;
    if (r < 0 || r >= ph) continue;
    const i = Math.floor(r), f = r - i;
    rows[i] += v * (1 - f);
    rows[i + 1] += v * f;
  }
  let score = 0;
  for (let i = 1; i < ph; i++) score += (rows[i] - rows[i - 1]) ** 2;
  return score;
}

function solve(A, b) { // as many equations as unknowns
  const n = b.length, m = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(m[j][i]) > Math.abs(m[p][i])) p = j;
    [m[i], m[p]] = [m[p], m[i]];
    if (Math.abs(m[i][i]) < 1e-9) return null;
    for (let j = 0; j < n; j++) if (j !== i) {
      const f = m[j][i] / m[i][i];
      for (let k = i; k <= n; k++) m[j][k] -= f * m[i][k];
    }
  }
  return m.map((r, i) => r[n] / r[i]);
}

// The tilt is measured in many small patches. A simple model, tilt = c0 + c1*x + c2*y, is
// fitted to them, and every text row is made level. This works for photos taken from the side.
// Text around a can bends more and more towards its edges. `close` (a cut-out label) uses
// narrower patches and a curve, tilt = c0 + c1*x + c2*y + c3*x^2 + c4*x^3, for that.
function flatten(canvas, close = false) {
  const W = canvas.width, H = canvas.height;
  const small = inkOf(canvas, 700);
  let base = 0, top = -1;
  for (let a = -15; a <= 15; a += .5) {
    const s = rowScore(small, 0, 0, small.w, small.h, a);
    if (s > top) { top = s; base = a; }
  }
  const big = inkOf(canvas, 1000), pw = Math.floor(big.w * (close ? .18 : .4)), spots = [];
  const ph = Math.floor(close ? Math.min(big.h, Math.max(big.h * .2, big.w * .12)) : big.h * .2);
  const across = close ? 11 : 5, down = 8, range = close ? 14 : 6, middle = range * 2;
  const terms = (x, y) => close ? [1, x, y, x * x, x * x * x] : [1, x, y];
  for (let j = 0; j < down; j++) for (let i = 0; i < across; i++) {
    const x = Math.floor((big.w - pw) * i / (across - 1)), y = Math.floor((big.h - ph) * j / (down - 1)), scores = [];
    for (let a = -range; a <= range; a += .5) scores.push(rowScore(big, x, y, pw, ph, base + a));
    const best = scores.indexOf(Math.max(...scores));
    const sharp = scores[best] / Math.max([...scores].sort((p, q) => p - q)[middle], 1);
    if (sharp > 1.6 && best > 0 && best < 2 * middle) // skip patches without text
      spots.push({x: (x + pw / 2) / big.w - .5, v: terms((x + pw / 2) / big.w - .5, (y + ph / 2) / big.h - .5), tilt: base - range + best * .5,
                  w: Math.sqrt(scores[best]) * Math.min(sharp, 4)});
  }
  let c = [base];
  const tilt = (x, y) => terms(x, y).reduce((t, v, i) => t + v * (c[i] || 0), 0);
  if (spots.length >= (close ? 10 : 6)) {
    let w = spots.map(s => s.w);
    const total = w.reduce((a, b) => a + b), n = spots[0].v.length;
    for (let round = 0; round < 8; round++) { // refit, trusting patches that disagree less and less
      const A = Array.from({length: n}, (_, i) => Array.from({length: n}, (_, j) =>
        spots.reduce((t, s, k) => t + w[k] * s.v[i] * s.v[j], 0) + (i === j && i > 2 ? total * 1e-5 : 0)));
      const fit = solve(A, Array.from({length: n}, (_, i) => spots.reduce((t, s, k) => t + w[k] * s.v[i] * s.tilt, 0)));
      if (!fit) break;
      c = fit;
      w = spots.map(s => s.w / (1 + (s.v.reduce((t, v, i) => t + v * c[i], 0) - s.tilt) ** 2));
    }
  }
  if (c.reduce((t, v) => t + Math.abs(v), 0) < .3) return canvas; // already straight
  // Don't guess a curve beyond the text that was measured.
  const from = close && spots.length ? Math.min(...spots.map(s => s.x)) - .04 : -1, to = close && spots.length ? Math.max(...spots.map(s => s.x)) + .04 : 1;
  const slope = (x, y) => Math.tan(tilt(Math.min(to, Math.max(from, x / W - .5)), Math.min(1, Math.max(0, y / H)) - .5) * Math.PI / 180);

  // Walk along each row from the middle to both sides, following its slope.
  const pad = Math.floor(W * .12), HH = H + 2 * pad, n = 80, mid = 40, step = (W - 1) / (n - 1);
  const Y = Array.from({length: n}, () => new Float32Array(HH));
  for (let r = 0; r < HH; r++) {
    Y[mid][r] = r - pad;
    for (let j = mid; j < n - 1; j++) Y[j + 1][r] = Y[j][r] + step * slope(j * step, Y[j][r]);
    for (let j = mid; j > 0; j--) Y[j - 1][r] = Y[j][r] - step * slope(j * step, Y[j][r]);
  }
  const src = new Uint32Array(pixels(canvas).buffer), out = new Uint32Array(W * HH).fill(0xffffffff);
  for (let x = 0; x < W; x++) {
    const j = Math.min(n - 2, Math.floor(x / step)), f = x / step - j, A = Y[j], B = Y[j + 1];
    for (let r = 0; r < HH; r++) {
      const y = A[r] * (1 - f) + B[r] * f, i = Math.floor(y);
      if (i < 0 || i >= H - 1) continue;
      const p = src[i * W + x], q = src[(i + 1) * W + x], t = Math.round((y - i) * 256), u = 256 - t;
      // Mix two pixels, red+blue together and green alone, which is quicker than one by one.
      out[r * W + x] = 0xff000000 | (((p & 0xff00ff) * u + (q & 0xff00ff) * t >>> 8) & 0xff00ff)
        | (((p & 0xff00) * u + (q & 0xff00) * t >>> 8) & 0xff00);
    }
  }
  const flat = new OffscreenCanvas(W, HH);
  flat.getContext("2d", {willReadFrequently: true}).putImageData(new ImageData(new Uint8ClampedArray(out.buffer), W, HH), 0, 0);
  return flat;
}

function turned(source, quarter) { // by a quarter (1), half (2) or three quarters (3) of a circle
  const side = quarter % 2, c = new OffscreenCanvas(side ? source.height : source.width, side ? source.width : source.height);
  const g = c.getContext("2d", {willReadFrequently: true});
  g.translate(c.width / 2, c.height / 2);
  g.rotate(quarter * Math.PI / 2);
  g.drawImage(source, -source.width / 2, -source.height / 2);
  return c;
}

// Part of the photo (all of it at first) as a straight, sharp image.
function prepare(photo, part) {
  const {x, y, w, h} = part || {x: 0, y: 0, w: photo.width, h: photo.height}, k = Math.min(1, READ_SIZE / Math.max(w, h));
  return flatten(draw(photo, Math.round(w * k), Math.round(h * k), x, y, w, h), !!part);
}

// When the label is only a small part of the photo, cut it out, so its letters get bigger.
function labelPart(photo, canvas, boxes) {
  if (!boxes.length) return null;
  const k = Math.max(photo.width / canvas.width, .001), pad = (canvas.height - photo.height / k) / 2;
  const at = (side, part) => boxes.map(b => b[side]).sort((a, b) => a - b)[Math[part > .5 ? "ceil" : "floor"]((boxes.length - 1) * part)];
  const x0 = at("x0", .03), x1 = at("x1", .97), y0 = at("y0", .03) - pad, y1 = at("y1", .97) - pad, mx = (x1 - x0) * .08, my = (y1 - y0) * .22;
  const x = Math.max(0, (x0 - mx) * k), y = Math.max(0, (y0 - my) * k);
  const w = Math.min(photo.width, (x1 + mx) * k) - x, h = Math.min(photo.height, (y1 + my) * k) - y;
  return w > 60 && h > 60 && w * h < photo.width * photo.height * .75 ? {x, y, w, h} : null;
}

// ---------- 2. Find the text lines ----------

// The best curve (a straight line, or up to x^3) through the middle of a line of text.
function follow(points, terms) {
  let c = null, trust = points.map(() => 1);
  for (let round = 0; round < 4; round++) {
    const v = points.map(([x]) => Array.from({length: terms}, (_, i) => x ** i));
    const A = Array.from({length: terms}, (_, i) => Array.from({length: terms}, (_, j) => v.reduce((t, r, k) => t + trust[k] * r[i] * r[j], i === j && i > 1 ? points.length * .002 : 0)));
    const fit = solve(A, Array.from({length: terms}, (_, i) => v.reduce((t, r, k) => t + trust[k] * r[i] * points[k][1], 0)));
    if (!fit) break;
    c = fit;
    trust = points.map(([, y], k) => 1 / (1 + (v[k].reduce((t, q, i) => t + q * c[i], 0) - y) ** 2));
  }
  return c || [points.reduce((t, p) => t + p[1], 0) / points.length];
}
function middleOf({from, wide, curve}, x) { // height of the middle of a line at x
  const u = Math.min(1.1, Math.max(-1.1, (x - from) / wide * 2 - 1));
  return curve.reduceRight((t, c) => t * u + c, 0);
}

async function findText({session}, canvas, size) {
  const W = canvas.width, H = canvas.height, k = size / Math.max(W, H);
  const w = Math.max(32, Math.round(W * k / 32) * 32), h = Math.max(32, Math.round(H * k / 32) * 32), n = w * h;
  const p = pixels(draw(canvas, w, h)), x = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    x[i] = (p[i * 4 + 2] / 255 - .485) / .229;
    x[n + i] = (p[i * 4 + 1] / 255 - .456) / .224;
    x[2 * n + i] = (p[i * 4] / 255 - .406) / .225;
  }
  const out = Object.values(await session.run({[session.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, h, w])}))[0].data;
  const seen = new Uint8Array(n), stack = new Int32Array(n), boxes = [], high = new Int32Array(w), low = new Int32Array(w);
  for (let start = 0; start < n; start++) {
    if (seen[start] || out[start] <= .3) continue;
    let top = 0, area = 0, sum = 0, x0 = w, y0 = h, x1 = 0, y1 = 0;
    high.fill(h); low.fill(-1);
    stack[top++] = start;
    seen[start] = 1;
    while (top) { // collect all touching text pixels
      const i = stack[--top], px = i % w, py = (i - px) / w;
      area++; sum += out[i];
      x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py);
      if (py < high[px]) high[px] = py;
      if (py > low[px]) low[px] = py;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const qx = px + dx, qy = py + dy, q = qy * w + qx;
        if (qx >= 0 && qy >= 0 && qx < w && qy < h && !seen[q] && out[q] > .3) { seen[q] = 1; stack[top++] = q; }
      }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (bw < 4 || bh < 4 || sum / area < .5) continue;
    // Text on a can is curved: follow the middle of the line from left to right.
    const thick = area / bw, flat = bh > bw, points = [];
    for (let px = x0; px <= x1; px++) if (low[px] >= 0) points.push([(px - x0) / Math.max(1, bw - 1) * 2 - 1, (high[px] + low[px]) / 2]);
    const curve = flat ? [(y0 + y1) / 2] : follow(points, bw > 8 * thick ? 4 : bw > 3 * thick ? 2 : 1);
    const tall = flat ? bh : Math.max(thick, 3), grow = area * 1.6 / (2 * (bw + tall)); // the network marks only the middle of a line
    const kx = W / w, ky = H / h, line = {
      x0: Math.max(0, Math.floor((x0 - grow) * kx)), x1: Math.min(W, Math.floor((x1 + 1 + grow) * kx) + 1),
      h: (tall + 2 * grow) * ky, from: x0 * kx, wide: Math.max(1, bw - 1) * kx, curve: curve.map((c, i) => (i ? c : c + .5) * ky)};
    const ys = [0, .25, .5, .75, 1].map(t => middleOf(line, line.x0 + t * (line.x1 - line.x0)));
    line.y0 = Math.max(0, Math.floor(Math.min(...ys) - line.h / 2));
    line.y1 = Math.min(H, Math.ceil(Math.max(...ys) + line.h / 2));
    boxes.push(line);
  }
  return boxes;
}

// Small print needs a bigger picture. Look at it in strips, so that weak phones can do it too.
async function findSmallText(find, canvas, boxes) {
  const heights = boxes.map(b => b.h).sort((a, b) => a - b), middle = heights[heights.length >> 1] || 20;
  const W = canvas.width, H = canvas.height, most = Math.max(W, H);
  const k = Math.min(1, 1920 / most, Math.max(1280 / most, 26 / middle)); // lines about 26 pixels high are easy to find
  const strip = Math.min(H, Math.round(800 / k)), lap = Math.round(Math.min(strip * .4, Math.max(3 * middle, 60 / k))), found = [];
  for (let y = 0; ; y += strip - lap) {
    const top = Math.max(0, Math.min(y, H - strip)), last = top + strip >= H;
    const part = draw(canvas, W, strip, 0, top, W, strip);
    for (const b of await findText(find, part, Math.max(W, strip) * k)) {
      if ((b.y0 < 3 && top > 0) || (b.y1 > strip - 3 && !last)) continue; // cut by the edge: the next strip has it whole
      const c = {...b, y0: b.y0 + top, y1: b.y1 + top, curve: b.curve.map((v, i) => i ? v : v + top)};
      const twin = found.findIndex(o => {
        const l = Math.max(o.x0, c.x0), r = Math.min(o.x1, c.x1);
        return r - l > .5 * Math.min(o.x1 - o.x0, c.x1 - c.x0) && Math.abs(middleOf(o, (l + r) / 2) - middleOf(c, (l + r) / 2)) < .5 * Math.min(o.h, c.h);
      });
      if (twin < 0) found.push(c);
      else if (c.x1 - c.x0 > found[twin].x1 - found[twin].x0) found[twin] = c;
    }
    if (last) return found.sort((a, b) => middleOf(a, a.x0) - middleOf(b, b.x0));
  }
}

// ---------- 3. Read each line ----------

// Cut one line out along its curve, as a straight strip of w x h pixels.
let seen = {}; // pixels of the last canvas
function straighten(canvas, b, w, h) {
  if (seen.canvas !== canvas) seen = {canvas, p: pixels(canvas)};
  const {p} = seen, W = canvas.width, H = canvas.height, out = new Uint8ClampedArray(w * h * 4), k = b.h / h, kx = (b.x1 - b.x0) / w;
  const many = Math.max(1, Math.min(4, Math.round(k))); // several looks per pixel when it gets smaller
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) {
    let R = 0, G = 0, B = 0;
    for (let i = 0; i < many; i++) {
      const sx = Math.min(W - 1.001, Math.max(0, b.x0 + (x + (i + .5) / many) * kx - .5)), middle = middleOf(b, sx);
      for (let j = 0; j < many; j++) {
        const sy = Math.min(H - 1.001, Math.max(0, middle + (y + (j + .5) / many) * k - b.h / 2 - .5));
        const X = sx | 0, Y = sy | 0, u = sx - X, v = sy - Y, q = (Y * W + X) * 4, r = q + W * 4;
        const a1 = (1 - u) * (1 - v), a2 = u * (1 - v), a3 = (1 - u) * v, a4 = u * v;
        R += p[q] * a1 + p[q + 4] * a2 + p[r] * a3 + p[r + 4] * a4;
        G += p[q + 1] * a1 + p[q + 5] * a2 + p[r + 1] * a3 + p[r + 5] * a4;
        B += p[q + 2] * a1 + p[q + 6] * a2 + p[r + 2] * a3 + p[r + 6] * a4;
      }
    }
    const o = (y * w + x) * 4, all = many * many;
    out[o] = R / all; out[o + 1] = G / all; out[o + 2] = B / all; out[o + 3] = 255;
  }
  return out;
}

async function readLine({session, chars}, canvas, b, paddle) { // two families of readers: PaddleOCR and EasyOCR
  const h = paddle ? 48 : 64, w = Math.max(h, Math.round(h * (b.x1 - b.x0) / b.h)), n = w * h;
  const p = straighten(canvas, b, w, h);
  const x = new Float32Array(paddle ? 3 * n : n);
  for (let i = 0; i < n; i++) {
    if (paddle) for (let c = 0; c < 3; c++) x[c * n + i] = p[i * 4 + 2 - c] / 127.5 - 1;
    else x[i] = (.299 * p[i * 4] + .587 * p[i * 4 + 1] + .114 * p[i * 4 + 2]) / 127.5 - 1;
  }
  const out = Object.values(await session.run({[session.inputNames[0]]: new ort.Tensor("float32", x, [1, paddle ? 3 : 1, h, w])}))[0];
  const [, steps, size] = out.dims, y = out.data;
  const places = []; // where each letter is, to see letters get narrower around a can
  let text = "", sure = 0, count = 0, before = 0;
  for (let t = 0; t < steps; t++) {
    let best = 0;
    for (let k = 1; k < size; k++) if (y[t * size + k] > y[t * size + best]) best = k;
    if (best && best !== before) {
      text += chars[best - 1] ?? " ";
      let chance = y[t * size + best];
      if (!paddle) { let all = 0; for (let k = 0; k < size; k++) all += Math.exp(y[t * size + k] - chance); chance = 1 / all; }
      sure += chance;
      count++;
      places.push(t);
    }
    before = best;
  }
  return {...b, text, places, sure: count ? sure / count : 0};
}

// Join the end of each line to the start of the line below, for words cut in half.
function wrappedWords(lines) {
  const joins = [];
  for (const a of lines) {
    const start = l => middleOf(l, l.x0);
    const below = lines.filter(b => Math.abs(b.x0 - a.x0) < 3 * a.h && start(b) - start(a) > .4 * a.h && start(b) - start(a) < 2 * a.h)
      .sort((p, q) => start(p) - start(q))[0];
    if (below) joins.push(a.text.trim().slice(-3) + below.text.trim().slice(0, 3));
  }
  return joins;
}

// ---------- Messages from the page ----------

let last = {}; // the last photo: {key, photo, canvas, boxes}

const readAll = async (kind, canvas, boxes, id) => {
  const [, read] = await getReady(kind, id), lines = [];
  const sizes = boxes.map(b => b.h).sort((a, b) => a - b), usual = sizes[sizes.length >> 1];
  for (const b of boxes) if (b.h < 5 * usual && b.y1 - b.y0 < 2.5 * (b.x1 - b.x0)) // no huge shapes, no text that runs up the side
    lines.push(await readLine(read, canvas, b, ["cjk", "korean5"].includes(MODELS[kind])));
  return lines;
};
const aFew = boxes => { // a few lines of medium length are enough for a guess
  const far = b => Math.abs(Math.log((b.x1 - b.x0) / b.h / 8));
  return [...boxes].sort((a, b) => far(a) - far(b)).slice(0, 6);
};
const LETTERS = {ko: /[가-힣]/, ru: /[а-я]/i, zh: /[㐀-鿿ぁ-ヿ]/, latin: /[a-z]/i};

// How sure is this reader about a few lines? Its own letters must be there: the Korean
// and Chinese readers also know A to Z.
async function howSure(kind, canvas, boxes, id) {
  const lines = await readAll(kind, canvas, aFew(boxes), id), text = lines.map(l => l.text).join("");
  const all = [...text].filter(c => /\p{L}/u.test(c)), own = all.filter(c => LETTERS[kind].test(c));
  // A reader that doesn't know the letters skips most of them, so few letters for the space are a bad sign.
  const filled = Math.min(1, text.replace(/ /g, "").length / (.6 * lines.reduce((n, l) => n + (l.x1 - l.x0) / l.h, 0)));
  return lines.reduce((n, l) => n + l.sure * l.text.length, 0) / Math.max(1, text.length) * (own.length > all.length * .4 ? 1 : .5) * filled;
}

// Find the language: the first reader that is sure AND finds an ingredient list wins.
// Being sure is not enough, because many Russian letters look like English ones.
async function findLanguage(canvas, boxes, order, careful, id) {
  await words;
  let best = null, spare = null;
  for (const start of order) {
    const sure = await howSure(start, canvas, boxes, id);
    if (sure < .8) { // probably other letters: don't read it all
      if (!spare || sure > spare.sure) spare = {kind: start, sure};
      continue;
    }
    const lines = await readAll(start, canvas, boxes, id), text = lines.map(l => l.text);
    // Chinese and Japanese share a reader. Japanese has its own small letters, or the title 原材料.
    const kind = start === "zh" && /[ぁ-ヿ]|原材料/.test(text.join("")) ? "ja" : start;
    const found = hasIngredients(text, kind);
    if (found || !best || sure > best.sure) best = {kind, lines, sure};
    if (found || (start === "ko" && sure > .85)) break; // Korean letters look like no others
    if (!careful && sure > .97) break;                  // the second look tries the rest
  }
  return best || {...spare, lines: await readAll(spare.kind, canvas, boxes, id)};
}

// Does the ingredient list go on around the side of a can, or outside the photo? Then the rest
// could hide something. Signs: a list line that ends close to the edge of the can, with letters
// that get narrower there or with more print after the part that could be read.
function cutSides(canvas, lines, kind) {
  const W = canvas.width, H = canvas.height, p = pixels(canvas), cut = {left: false, right: false};
  const differ = (x, y, z) => { // between two points of a row; null outside the photo
    const a = (y * W + x) * 4, b = (y * W + z) * 4;
    if (p[a] + p[a + 1] + p[a + 2] === 765 && p[b] + p[b + 1] + p[b + 2] === 765) return null;
    return Math.max(Math.abs(p[a] - p[b]), Math.abs(p[a + 1] - p[b + 1]), Math.abs(p[a + 2] - p[b + 2]));
  };
  for (const line of lines) {
    if (line.text.length < 4 || !commonWords([line.text], kind)) continue;
    const h = line.h, near = Math.max(2, Math.round(h * .1)), far = Math.max(4, Math.round(h * .5));
    const gaps = line.places.slice(1).map((t, i) => t - line.places[i]), some = ["ko", "ja", "zh"].includes(kind) ? 3 : 7;
    const usual = [...gaps].sort((a, b) => a - b)[gaps.length >> 1] || 1;
    for (const [side, way, end] of [["left", -1, line.x0], ["right", 1, line.x1]]) {
      const middle = middleOf(line, end);
      if (cut[side]) continue;
      if (way < 0 ? end < .3 * h : end > W - .3 * h) { cut[side] = true; continue; } // at the edge of the photo
      const rows = [];
      for (let y = Math.max(0, Math.round(middle - 2 * h)); y < Math.min(H, middle + 2 * h); y += Math.max(1, Math.round(h / 12))) rows.push(y);
      let edge = 0;
      for (let d = Math.round(-.5 * h); d < 3.5 * h && !edge; d += 2) {
        const x = Math.round(end + way * d);
        if (x - far < 0 || x + far >= W) break;
        let good = 0, all = 0;
        for (const y of rows) {
          const a = differ(x - near, y, x + near);
          if (a === null) continue;
          all++;
          if (a > 22 && a > .5 * differ(x - far, y, x + far) && differ(x - far, y, x + far) > 22) good++; // sharp, unlike shine
        }
        if (all > rows.length * .5 && good > all * .85) edge = d || 1;
      }
      if (!edge) continue;
      // Is it only the edge of a box on the label? Then other lines close by go on past it.
      const wall = end + way * edge;
      if (lines.some(l => l.sure > .7 && l.text.length > 4 && Math.abs(middleOf(l, way < 0 ? l.x0 : l.x1) - middle) < 8 * h
        && way * ((way < 0 ? l.x0 : l.x1) - wall) > 1.5 * h)) continue;
      const last = way < 0 ? gaps.slice(0, some) : gaps.slice(-some);
      const narrow = gaps.length > 2 * some && last.reduce((a, b) => a + b, 0) / some < .75 * usual;
      let print = 0, columns = 0;
      for (let d = Math.round(.2 * h); d < edge - .2 * h; d++, columns++) {
        const x = Math.round(end + way * d);
        let low = 255, high = 0;
        for (let y = Math.max(0, Math.round(middle - h / 2)); y < Math.min(H, middle + h / 2); y++) { const v = p[(y * W + x) * 4 + 1]; low = Math.min(low, v); high = Math.max(high, v); }
        if (high - low > 45) print++;
      }
      if (narrow || edge < .4 * h || (columns > .3 * h && print > .4 * columns)) cut[side] = true;
    }
  }
  return cut;
}

// Photos of cans are often taken sideways. Lines of text that are taller than wide give it
// away. Then try both ways up, and keep the one that reads best.
async function upright(find, photo, kinds, id) {
  const look = async image => {
    const canvas = prepare(image);
    return {photo: image, canvas, boxes: await findText(find, canvas, FAST)};
  };
  const first = await look(photo);
  const tall = first.boxes.filter(b => b.y1 - b.y0 > 1.8 * (b.x1 - b.x0)).length, wide = first.boxes.filter(b => b.x1 - b.x0 > 1.8 * (b.y1 - b.y0)).length;
  if (tall < 3 || tall <= wide) return first;
  let best = null;
  for (const quarter of [1, 3]) {
    const way = await look(turned(photo, quarter));
    way.sure = 0;
    for (const kind of kinds) way.sure = Math.max(way.sure, await howSure(kind, way.canvas, way.boxes, id));
    if (!best || way.sure > best.sure) best = way;
    if (best.sure > .9) break;
  }
  return best;
}

async function answer({id, task, kind, order, file, careful}) {
  if (task === "ready") { await getReady(kind, id); return {}; }
  const find = await model("find"), kinds = kind === "auto" ? order.slice(0, 2) : [kind === "ja" ? "zh" : kind];
  if (last.key !== file.key) {
    last.photo?.close?.();
    last = {key: file.key};
    Object.assign(last, await upright(find, await createImageBitmap(file.blob, {imageOrientation: "from-image"}), kinds, id));
  }
  let {canvas, boxes} = last;
  if (careful) {
    if (boxes.length < 8) boxes = [...boxes, ...await findSmallText(find, canvas, boxes)]; // tiny lines can look like one blob at first
    const part = labelPart(last.photo, canvas, boxes);
    if (part) {
      canvas = prepare(last.photo, part);
      boxes = await findText(find, canvas, FAST);
    }
    boxes = await findSmallText(find, canvas, boxes);
  }
  let lines;
  if (kind === "auto") ({kind, lines} = await findLanguage(canvas, boxes, order, careful, id));
  else lines = await readAll(kind, canvas, boxes, id);
  return {kind, lines: lines.map(l => l.text), extra: wrappedWords(lines), cut: cutSides(canvas, lines, kind), blurry: lines.filter(l => l.text.length >= 8 && l.sure < .75).length};
}

let queue = Promise.resolve(); // one job at a time
onmessage = ({data}) => {
  queue = queue.then(() => answer(data)).then(result => postMessage({id: data.id, result}),
    error => postMessage({id: data.id, error: String(error?.message || error)}));
};
