/* videotrack.js - track players from a fixed-camera video, entirely in the browser.
 *
 * Pure functions (testable in Node) plus one browser-only driver (VT.run).
 * Method: 4 clicked pitch landmarks -> homography (pixel -> pitch metres);
 * median background over the clip; foreground blobs sized by the homography;
 * blob foot point -> pitch coordinates; shirt colour 2-means -> teams;
 * greedy nearest-neighbour tracking per team.
 *
 * Limits (be honest in the report): players who stand still for most of the
 * clip fade into the median background; touching players can merge; the ball
 * is not tracked; accuracy has only been measured on a synthetic clip.
 */
(function (root) {
  "use strict";
  const PW = 105, PH = 68, BD = 16.5, BY0 = (PH - 40.32) / 2, BY1 = PH - BY0;

  const LANDMARKS = {
    left: { label: "Left penalty area", pts: [[0, BY0], [BD, BY0], [BD, BY1], [0, BY1]], names: ["goal line / top", "box front / top", "box front / bottom", "goal line / bottom"] },
    right: { label: "Right penalty area", pts: [[PW, BY0], [PW - BD, BY0], [PW - BD, BY1], [PW, BY1]], names: ["goal line / top", "box front / top", "box front / bottom", "goal line / bottom"] },
    pitch: { label: "Whole pitch (4 corners)", pts: [[0, 0], [PW, 0], [PW, PH], [0, PH]], names: ["top-left corner", "top-right corner", "bottom-right corner", "bottom-left corner"] }
  };

  /* ---------- homography ---------- */
  function solveLinear(A, b) {                      // Gaussian elimination with partial pivoting
    const n = b.length, M = A.map((r, i) => r.concat(b[i]));
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) throw new Error("Calibration points are degenerate (collinear or repeated)");
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = c + 1; r < n; r++) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
    }
    const x = new Array(n).fill(0);
    for (let r = n - 1; r >= 0; r--) { let s = M[r][n]; for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k]; x[r] = s / M[r][r]; }
    return x;
  }
  function homography(src, dst) {                   // 4 point pairs -> 3x3 (row-major, h33 = 1)
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = src[i], [u, v] = dst[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    const h = solveLinear(A, b); return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }
  function applyH(H, x, y) { const w = H[6] * x + H[7] * y + H[8]; return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w]; }
  function invert3(m) {
    const [a, b, c, d, e, f, g, h, i] = m, A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g, det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-14) throw new Error("Cannot invert homography");
    return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
  }

  /* ---------- background and foreground ---------- */
  function medianBackground(frames, w, h) {          // frames: Uint8ClampedArray RGBA, same size
    const n = frames.length, out = new Uint8Array(w * h * 3), buf = new Array(n), mid = n >> 1;
    for (let p = 0; p < w * h; p++) for (let c = 0; c < 3; c++) {
      for (let k = 0; k < n; k++) buf[k] = frames[k][p * 4 + c];
      buf.sort((a, b) => a - b); out[p * 3 + c] = buf[mid];
    }
    return out;
  }
  function foreground(rgba, bg, w, h, thr) {
    const m = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) {
      const d = Math.max(Math.abs(rgba[p * 4] - bg[p * 3]), Math.abs(rgba[p * 4 + 1] - bg[p * 3 + 1]), Math.abs(rgba[p * 4 + 2] - bg[p * 3 + 2]));
      m[p] = d > thr ? 1 : 0;
    }
    return m;
  }
  function components(mask, w, h, minArea) {         // 4-connected flood fill with an explicit stack
    const seen = new Uint8Array(w * h), out = [], stack = [];
    for (let s = 0; s < w * h; s++) {
      if (!mask[s] || seen[s]) continue;
      let x0 = w, y0 = h, x1 = 0, y1 = 0, area = 0; stack.length = 0; stack.push(s); seen[s] = 1;
      while (stack.length) {
        const p = stack.pop(), x = p % w, y = (p / w) | 0; area++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > 0 && mask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
        if (x < w - 1 && mask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
        if (y > 0 && mask[p - w] && !seen[p - w]) { seen[p - w] = 1; stack.push(p - w); }
        if (y < h - 1 && mask[p + w] && !seen[p + w]) { seen[p + w] = 1; stack.push(p + w); }
      }
      if (area >= minArea) out.push({ x0, y0, x1, y1, area });
    }
    return out;
  }

  /* pixels per metre for an upright person standing at a pitch point */
  function personScale(Hinv, px, py) {
    const a = applyH(Hinv, px, py), bx = applyH(Hinv, px + 1, py), by = applyH(Hinv, px, py + 1);
    return Math.max(Math.abs(bx[0] - a[0]), Math.abs(by[0] - a[0]), 0.5 * Math.hypot(bx[0] - a[0], bx[1] - a[1]), 0.5 * Math.hypot(by[0] - a[0], by[1] - a[1]));
  }

  function detect(rgba, bg, w, h, H, Hinv, opt) {
    const o = Object.assign({ thr: 38, minArea: 12 }, opt || {}), mask = foreground(rgba, bg, w, h, o.thr), comps = components(mask, w, h, o.minArea), dets = [];
    for (const c of comps) {
      const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1, fx = (c.x0 + c.x1) / 2, fy = c.y1;
      const [px, py] = applyH(H, fx, fy);
      if (!isFinite(px) || px < -3 || px > PW + 3 || py < -3 || py > PH + 3) continue;       // off the pitch
      const k = personScale(Hinv, px, py);
      if (!(k > 1)) continue;
      if (bh < 0.8 * k || bh > 2.7 * k || bw < 0.15 * k || bw > 3.2 * k) continue;           // wrong size for a person
      const n = Math.max(1, Math.min(3, Math.round(bw / (0.65 * k))));                         // split touching players
      for (let i = 0; i < n; i++) {
        const sx0 = Math.round(c.x0 + (bw * i) / n), sx1 = Math.round(c.x0 + (bw * (i + 1)) / n) - 1, cx = (sx0 + sx1) / 2;
        const [qx, qy] = applyH(H, cx, c.y1);
        const col = shirtColour(rgba, mask, w, sx0, sx1, c.y0, c.y1);
        if (col) dets.push({ x: qx, y: qy, col, fx: cx, fy: c.y1 });
      }
    }
    return dets;
  }
  function shirtColour(rgba, mask, w, x0, x1, y0, y1) {  // median colour of foreground pixels in the torso band
    const ty0 = Math.round(y0 + (y1 - y0) * 0.12), ty1 = Math.round(y0 + (y1 - y0) * 0.5), R = [], G = [], B = [];
    for (let y = ty0; y <= ty1; y++) for (let x = x0; x <= x1; x++) { const p = y * w + x; if (mask[p]) { R.push(rgba[p * 4]); G.push(rgba[p * 4 + 1]); B.push(rgba[p * 4 + 2]); } }
    if (R.length < 3) return null;
    const med = a => { a.sort((u, v) => u - v); return a[a.length >> 1]; };
    return [med(R), med(G), med(B)];
  }

  /* ---------- teams ---------- */
  function kmeans2(pts) {
    if (pts.length < 2) return pts.map(() => 0);
    const d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
    let i = 0, best = -1; pts.forEach((p, k) => { const d = d2(p, pts[0]); if (d > best) { best = d; i = k; } });
    let j = 0; best = -1; pts.forEach((p, k) => { const d = d2(p, pts[i]); if (d > best) { best = d; j = k; } });
    let c = [pts[i].slice(), pts[j].slice()], lab = new Array(pts.length).fill(0);
    for (let it = 0; it < 40; it++) {
      const nl = pts.map(p => d2(p, c[0]) <= d2(p, c[1]) ? 0 : 1);
      for (const t of [0, 1]) { const m = pts.filter((_, k) => nl[k] === t); if (m.length) c[t] = [0, 1, 2].map(ch => m.reduce((s, p) => s + p[ch], 0) / m.length); }
      if (nl.every((v, k) => v === lab[k])) break; lab = nl;
    }
    return lab;
  }

  /* ---------- tracking ---------- */
  function assign(tracks, dets, gate) {              // greedy nearest-neighbour, closest pairs first
    const pairs = [];
    tracks.forEach((t, ti) => dets.forEach((d, di) => { const dist = Math.hypot(t.x - d.x, t.y - d.y); if (dist <= gate) pairs.push([dist, ti, di]); }));
    pairs.sort((a, b) => a[0] - b[0]);
    const tu = new Set(), du = new Set(), out = [];
    for (const [, ti, di] of pairs) if (!tu.has(ti) && !du.has(di)) { tu.add(ti); du.add(di); out.push([ti, di]); }
    return { pairs: out, freeDets: dets.map((_, i) => i).filter(i => !du.has(i)) };
  }

  /* detsByFrame: [{t, dets:[{x,y,col}]}] -> tracking.json contract */
  function buildTracking(detsByFrame, fps, opt) {
    const o = Object.assign({ maxSpeed: 11, hold: 5, maxPerTeam: 11, minLife: 3 }, opt || {});
    const all = []; detsByFrame.forEach(f => f.dets.forEach(d => all.push(d)));
    if (all.length < 2) throw new Error("No players were detected. Check the calibration points and the start time.");
    const lab = kmeans2(all.map(d => d.col)); let k = 0; detsByFrame.forEach(f => f.dets.forEach(d => { d.team = lab[k++]; }));
    const gate = o.maxSpeed / fps + 0.8, tracks = [[], []], rows = [];
    detsByFrame.forEach((f, fi) => {
      for (const team of [0, 1]) {
        const ds = f.dets.filter(d => d.team === team), active = tracks[team].filter(t => fi - t.last <= o.hold);
        const { pairs, freeDets } = assign(active, ds, gate * Math.max(1, 1));
        for (const [ti, di] of pairs) { const t = active[ti], d = ds[di]; t.x = t.x * 0.35 + d.x * 0.65; t.y = t.y * 0.35 + d.y * 0.65; t.last = fi; t.life++; t.hist.push([fi, t.x, t.y]); }
        for (const di of freeDets) { const d = ds[di]; tracks[team].push({ x: d.x, y: d.y, last: fi, life: 1, hist: [[fi, d.x, d.y]], team }); }
      }
    });
    // keep the longest tracks per team, give them ids 1..11 (team 1: 12..22)
    const kept = [0, 1].map(team => tracks[team].filter(t => t.life >= o.minLife).sort((a, b) => b.life - a.life).slice(0, o.maxPerTeam));
    const frames = detsByFrame.map(f => ({ t: Math.round(f.t * 1000) / 1000, players: [] }));
    kept.forEach((list, team) => list.forEach((t, n) => {
      const id = team * 11 + n + 1, h = t.hist;
      for (let i = 0; i < h.length; i++) {
        frames[h[i][0]].players.push({ id, team, x: Math.round(h[i][1] * 100) / 100, y: Math.round(h[i][2] * 100) / 100 });
        if (i + 1 < h.length) for (let g = h[i][0] + 1; g < h[i + 1][0]; g++) {      // fill short gaps by interpolation
          const u = (g - h[i][0]) / (h[i + 1][0] - h[i][0]);
          frames[g].players.push({ id, team, x: Math.round((h[i][1] + (h[i + 1][1] - h[i][1]) * u) * 100) / 100, y: Math.round((h[i][2] + (h[i + 1][2] - h[i][2]) * u) * 100) / 100 });
        }
      }
    }));
    const clean = frames.filter(f => f.players.length);
    return { fps, source: "browser video tracker (experimental)", frames: clean, stats: { detections: all.length, frames: frames.length, tracks: [kept[0].length, kept[1].length] } };
  }

  /* ---------- browser driver ---------- */
  function seek(video, t) {
    return new Promise((res, rej) => {
      const ok = () => { video.removeEventListener("seeked", ok); video.removeEventListener("error", bad); res(); };
      const bad = () => { video.removeEventListener("seeked", ok); video.removeEventListener("error", bad); rej(new Error("Video seek failed")); };
      video.addEventListener("seeked", ok); video.addEventListener("error", bad); video.currentTime = t;
    });
  }
  async function run(video, clicks, opt) {            // clicks: 4 [x,y] in video pixels; opt: {set, start, length, fps, width, thr, onProgress, cancel}
    const o = Object.assign({ set: "pitch", start: 0, length: 20, fps: 5, width: 480, thr: 38, onProgress() {}, cancel: { v: false } }, opt || {});
    const w = o.width, h = Math.round(w * video.videoHeight / video.videoWidth), sc = w / video.videoWidth;
    const cv = document.createElement("canvas"); cv.width = w; cv.height = h; const cx = cv.getContext("2d", { willReadFrequently: true });
    const H = homography(clicks.map(p => [p[0] * sc, p[1] * sc]), LANDMARKS[o.set].pts), Hinv = invert3(H);
    const dur = Math.min(o.length, Math.max(0.5, video.duration - o.start)), n = Math.max(2, Math.floor(dur * o.fps)), grab = async t => { await seek(video, t); cx.drawImage(video, 0, 0, w, h); return cx.getImageData(0, 0, w, h).data.slice(); };
    const sample = []; const ns = Math.min(15, n);
    for (let i = 0; i < ns; i++) { if (o.cancel.v) throw new Error("Cancelled"); sample.push(await grab(o.start + (dur * i) / ns)); o.onProgress(0.15 * (i + 1) / ns, "Building background"); }
    const bg = medianBackground(sample, w, h), dets = [];
    for (let i = 0; i < n; i++) {
      if (o.cancel.v) throw new Error("Cancelled");
      const t = o.start + i / o.fps, px = await grab(t);
      dets.push({ t: i / o.fps, dets: detect(px, bg, w, h, H, Hinv, { thr: o.thr }) });
      o.onProgress(0.15 + 0.8 * (i + 1) / n, "Frame " + (i + 1) + " of " + n);
    }
    o.onProgress(0.97, "Building tracks");
    return buildTracking(dets, o.fps);
  }

  const VT = { LANDMARKS, homography, applyH, invert3, medianBackground, foreground, components, personScale, detect, kmeans2, assign, buildTracking, run };
  if (typeof module !== "undefined" && module.exports) module.exports = VT; else root.VT = VT;
})(typeof window !== "undefined" ? window : globalThis);
