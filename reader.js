// Reads the text in a photo, on the person's own phone or computer. Runs in the background
// (a "worker"), so the page stays smooth. Photos never leave the device.
//
// 1. flatten: straighten the photo        2. findText: find where the text lines are
// 3. readLine: turn each line into letters
import * as ort from "./vendor/ort.wasm.min.mjs";
import {hasIngredients, useWords} from "./checker.js";

const words = fetch(new URL("data/words.json", import.meta.url)).then(r => r.json()).then(useWords);

ort.env.wasm.wasmPaths = new URL("./vendor/", import.meta.url).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

const READ_SIZE = 2400;             // letters are read from a sharp image
const FAST = 960, CAREFUL = 1280;   // finding the text works on a smaller, faster one
const MODELS = {ko: "korean", latin: "latin", ru: "cyrillic", ja: "cjk", zh: "cjk"};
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

// Small image where dark letters are bright and everything else is dark.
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
  const closed = sweep(sweep(gray, Math.max), Math.min);
  for (let i = 0; i < gray.length; i++) gray[i] = closed[i] - gray[i];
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

function solve3(A, b) { // three equations, three unknowns
  const m = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < 3; i++) {
    let p = i;
    for (let j = i + 1; j < 3; j++) if (Math.abs(m[j][i]) > Math.abs(m[p][i])) p = j;
    [m[i], m[p]] = [m[p], m[i]];
    if (Math.abs(m[i][i]) < 1e-9) return null;
    for (let j = 0; j < 3; j++) if (j !== i) {
      const f = m[j][i] / m[i][i];
      for (let k = i; k < 4; k++) m[j][k] -= f * m[i][k];
    }
  }
  return m.map((r, i) => r[3] / r[i]);
}

// The tilt is measured in many small patches. A simple model, tilt = c0 + c1*x + c2*y, is
// fitted to them, and every text row is made level. This works for photos taken from the side.
function flatten(canvas) {
  const W = canvas.width, H = canvas.height;
  const small = inkOf(canvas, 700);
  let base = 0, top = -1;
  for (let a = -15; a <= 15; a += .5) {
    const s = rowScore(small, 0, 0, small.w, small.h, a);
    if (s > top) { top = s; base = a; }
  }
  const big = inkOf(canvas, 1000), ph = Math.floor(big.h * .2), pw = Math.floor(big.w * .4), spots = [];
  for (let j = 0; j < 8; j++) for (let i = 0; i < 5; i++) {
    const x = Math.floor((big.w - pw) * i / 4), y = Math.floor((big.h - ph) * j / 7), scores = [];
    for (let a = -6; a <= 6; a += .5) scores.push(rowScore(big, x, y, pw, ph, base + a));
    const best = scores.indexOf(Math.max(...scores));
    const sharp = scores[best] / Math.max([...scores].sort((p, q) => p - q)[12], 1);
    if (sharp > 1.6 && best > 0 && best < 24) // skip patches without text
      spots.push({v: [1, (x + pw / 2) / big.w - .5, (y + ph / 2) / big.h - .5], tilt: base - 6 + best * .5,
                  w: Math.sqrt(scores[best]) * Math.min(sharp, 4)});
  }
  let c = [base, 0, 0];
  if (spots.length >= 6) {
    let w = spots.map(s => s.w);
    for (let n = 0; n < 8; n++) { // refit, trusting patches that disagree less and less
      const A = [0, 1, 2].map(i => [0, 1, 2].map(j => spots.reduce((t, s, k) => t + w[k] * s.v[i] * s.v[j], 0)));
      const fit = solve3(A, [0, 1, 2].map(i => spots.reduce((t, s, k) => t + w[k] * s.v[i] * s.tilt, 0)));
      if (!fit) break;
      c = fit;
      w = spots.map(s => s.w / (1 + (s.v[0] * c[0] + s.v[1] * c[1] + s.v[2] * c[2] - s.tilt) ** 2));
    }
  }
  if (Math.abs(c[0]) + Math.abs(c[1]) + Math.abs(c[2]) < .3) return canvas; // already straight
  const slope = (x, y) => Math.tan((c[0] + c[1] * (x / W - .5) + c[2] * (Math.min(1, Math.max(0, y / H)) - .5)) * Math.PI / 180);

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

// Part of the photo (all of it at first) as a straight, sharp image.
function prepare(photo, {x, y, w, h} = {x: 0, y: 0, w: photo.width, h: photo.height}) {
  const k = Math.min(1, READ_SIZE / Math.max(w, h));
  return flatten(draw(photo, Math.round(w * k), Math.round(h * k), x, y, w, h));
}

// When the label is only a small part of the photo, cut it out, so its letters get bigger.
function labelPart(photo, canvas, boxes) {
  if (!boxes.length) return null;
  const k = Math.max(photo.width / canvas.width, .001), pad = (canvas.height - photo.height / k) / 2;
  const at = (side, part) => boxes.map(b => b[side]).sort((a, b) => a - b)[Math.floor((boxes.length - 1) * part)];
  const x0 = at("x0", .03), x1 = at("x1", .97), y0 = at("y0", .03) - pad, y1 = at("y1", .97) - pad, mx = (x1 - x0) * .08, my = (y1 - y0) * .22;
  const x = Math.max(0, (x0 - mx) * k), y = Math.max(0, (y0 - my) * k);
  const w = Math.min(photo.width, (x1 + mx) * k) - x, h = Math.min(photo.height, (y1 + my) * k) - y;
  return w > 60 && h > 60 && w * h < photo.width * photo.height * .75 ? {x, y, w, h} : null;
}

// ---------- 2. Find the text lines ----------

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
  const seen = new Uint8Array(n), stack = new Int32Array(n), boxes = [];
  for (let start = 0; start < n; start++) {
    if (seen[start] || out[start] <= .3) continue;
    let top = 0, area = 0, sum = 0, x0 = w, y0 = h, x1 = 0, y1 = 0;
    stack[top++] = start;
    seen[start] = 1;
    while (top) { // collect all touching text pixels
      const i = stack[--top], px = i % w, py = (i - px) / w;
      area++; sum += out[i];
      x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const qx = px + dx, qy = py + dy, q = qy * w + qx;
        if (qx >= 0 && qy >= 0 && qx < w && qy < h && !seen[q] && out[q] > .3) { seen[q] = 1; stack[top++] = q; }
      }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (bw < 4 || bh < 4 || sum / area < .5) continue;
    const grow = area * 1.6 / (2 * (bw + bh)); // the network marks only the middle of a line
    boxes.push({x0: Math.max(0, Math.floor((x0 - grow) * W / w)), y0: Math.max(0, Math.floor((y0 - grow) * H / h)),
                x1: Math.min(W, Math.floor((x1 + 1 + grow) * W / w) + 1), y1: Math.min(H, Math.floor((y1 + 1 + grow) * H / h) + 1)});
  }
  return boxes;
}

// ---------- 3. Read each line ----------

async function readLine({session, chars}, canvas, b, cjk) {
  const bw = b.x1 - b.x0, bh = b.y1 - b.y0, h = cjk ? 48 : 64, w = Math.max(h, Math.round(h * bw / bh)), n = w * h;
  const p = pixels(draw(canvas, w, h, b.x0, b.y0, bw, bh));
  const x = new Float32Array(cjk ? 3 * n : n);
  for (let i = 0; i < n; i++) {
    if (cjk) for (let c = 0; c < 3; c++) x[c * n + i] = p[i * 4 + 2 - c] / 127.5 - 1;
    else x[i] = (.299 * p[i * 4] + .587 * p[i * 4 + 1] + .114 * p[i * 4 + 2]) / 127.5 - 1;
  }
  const out = Object.values(await session.run({[session.inputNames[0]]: new ort.Tensor("float32", x, [1, cjk ? 3 : 1, h, w])}))[0];
  const [, steps, size] = out.dims, y = out.data;
  let text = "", sure = 0, count = 0, before = 0;
  for (let t = 0; t < steps; t++) {
    let best = 0;
    for (let k = 1; k < size; k++) if (y[t * size + k] > y[t * size + best]) best = k;
    if (best && best !== before) {
      text += chars[best - 1] ?? " ";
      let chance = y[t * size + best];
      if (!cjk) { let all = 0; for (let k = 0; k < size; k++) all += Math.exp(y[t * size + k] - chance); chance = 1 / all; }
      sure += chance;
      count++;
    }
    before = best;
  }
  return {...b, text, sure: count ? sure / count : 0};
}

// Join the end of each line to the start of the line below, for words cut in half.
function wrappedWords(lines) {
  const joins = [];
  for (const a of lines) {
    const height = a.y1 - a.y0;
    const below = lines.filter(b => Math.abs(b.x0 - a.x0) < 3 * height && b.y0 > a.y0 && b.y0 - a.y0 < 2 * height && b.y0 > a.y1 - height * .6)
      .sort((p, q) => p.y0 - q.y0)[0];
    if (below) joins.push(a.text.trim().slice(-3) + below.text.trim().slice(0, 3));
  }
  return joins;
}

// ---------- Messages from the page ----------

let last = {}; // the last photo: {key, photo, canvas, boxes}

const readAll = async (kind, canvas, boxes, id) => {
  const [, read] = await getReady(kind, id), lines = [];
  for (const b of boxes) lines.push(await readLine(read, canvas, b, MODELS[kind] === "cjk"));
  return lines;
};
const aFew = boxes => { // a few lines of medium length are enough for a guess
  const far = b => Math.abs(Math.log((b.x1 - b.x0) / (b.y1 - b.y0) / 8));
  return [...boxes].sort((a, b) => far(a) - far(b)).slice(0, 6);
};
const LETTERS = {ko: /[가-힣]/, ru: /[а-я]/i, zh: /[㐀-鿿ぁ-ヿ]/, latin: /[a-z]/i};

// How sure is this reader about a few lines? Its own letters must be there: the Korean
// and Chinese readers also know A to Z.
async function howSure(kind, canvas, boxes, id) {
  const lines = await readAll(kind, canvas, aFew(boxes), id), text = lines.map(l => l.text).join("");
  const all = [...text].filter(c => /\p{L}/u.test(c)), own = all.filter(c => LETTERS[kind].test(c));
  return lines.reduce((n, l) => n + l.sure * l.text.length, 0) / Math.max(1, text.length) * (own.length > all.length * .4 ? 1 : .5);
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

async function answer({id, task, kind, order, file, careful}) {
  if (task === "ready") { await getReady(kind, id); return {}; }
  const find = await model("find");
  if (last.key !== file.key) {
    last.photo?.close();
    last = {key: file.key, photo: await createImageBitmap(file.blob, {imageOrientation: "from-image"})};
    last.canvas = prepare(last.photo);
    last.boxes = await findText(find, last.canvas, FAST);
  }
  let {canvas, boxes} = last;
  if (careful) {
    const part = labelPart(last.photo, canvas, boxes);
    if (part) canvas = prepare(last.photo, part);
    boxes = await findText(find, canvas, part ? FAST : CAREFUL);
  }
  let lines;
  if (kind === "auto") ({kind, lines} = await findLanguage(canvas, boxes, order, careful, id));
  else lines = await readAll(kind, canvas, boxes, id);
  return {kind, lines: lines.map(l => l.text), extra: wrappedWords(lines), blurry: lines.filter(l => l.text.length >= 8 && l.sure < .75).length};
}

let queue = Promise.resolve(); // one job at a time
onmessage = ({data}) => {
  queue = queue.then(() => answer(data)).then(result => postMessage({id: data.id, result}),
    error => postMessage({id: data.id, error: String(error?.message || error)}));
};
