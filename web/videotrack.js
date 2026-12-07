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

  const R_CIRC = 9.15, SY0 = PH / 2 - 9.16, SY1 = PH / 2 + 9.16;
  const FEATURES = {                                   // named pitch features (metres) for "custom" calibration
    "Centre circle: top": [PW / 2, PH / 2 - R_CIRC], "Centre circle: right": [PW / 2 + R_CIRC, PH / 2],
    "Centre circle: bottom": [PW / 2, PH / 2 + R_CIRC], "Centre circle: left": [PW / 2 - R_CIRC, PH / 2],
    "Centre spot": [PW / 2, PH / 2], "Halfway line: top end": [PW / 2, 0], "Halfway line: bottom end": [PW / 2, PH],
    "Left box: goal line top": [0, BY0], "Left box: front top": [BD, BY0], "Left box: front bottom": [BD, BY1], "Left box: goal line bottom": [0, BY1],
    "Left 6-yard: goal line top": [0, SY0], "Left 6-yard: front top": [5.5, SY0], "Left 6-yard: front bottom": [5.5, SY1], "Left 6-yard: goal line bottom": [0, SY1],
    "Left penalty spot": [11, PH / 2],
    "Right box: goal line top": [PW, BY0], "Right box: front top": [PW - BD, BY0], "Right box: front bottom": [PW - BD, BY1], "Right box: goal line bottom": [PW, BY1],
    "Right 6-yard: goal line top": [PW, SY0], "Right 6-yard: front top": [PW - 5.5, SY0], "Right 6-yard: front bottom": [PW - 5.5, SY1], "Right 6-yard: goal line bottom": [PW, SY1],
    "Right penalty spot": [PW - 11, PH / 2],
    "Corner: top-left": [0, 0], "Corner: top-right": [PW, 0], "Corner: bottom-right": [PW, PH], "Corner: bottom-left": [0, PH]
  };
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

  function detect(rgba, bg, w, h, H, Hinv, opt) {      // fixed camera, background-difference detector
    const o = Object.assign({ thr: 38, minArea: 12 }, opt || {});
    return detectMask(rgba, foreground(rgba, bg, w, h, o.thr), w, h, H, Hinv, o);
  }
  function detectMask(rgba, mask, w, h, H, Hinv, o) {
    const comps = components(mask, w, h, o.minArea || 12), dets = [];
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
        if (col) dets.push({ x: qx, y: qy, col, fx: cx, fy: c.y1, bw, bh });
      }
    }
    return dets;
  }

  /* ---------- colour detector (works while the camera moves) ---------- */
  function grassMask(rgba, w, h) {                    // green-dominant pixels
    const m = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) { const r = rgba[p * 4], g = rgba[p * 4 + 1], b = rgba[p * 4 + 2]; m[p] = (g > 40 && g - Math.max(r, b) > 8) ? 1 : 0; }
    return m;
  }
  function erode(m, w, h) {
    const o = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const p = y * w + x; if (m[p] && m[p - 1] && m[p + 1] && m[p - w] && m[p + w] && m[p - w - 1] && m[p - w + 1] && m[p + w - 1] && m[p + w + 1]) o[p] = 1; }
    return o;
  }
  function dilate(m, w, h) {
    const o = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const p = y * w + x; if (m[p] || m[p - 1] || m[p + 1] || m[p - w] || m[p + w] || m[p - w - 1] || m[p - w + 1] || m[p + w - 1] || m[p + w + 1]) o[p] = 1; }
    return o;
  }
  /* pixels that are NOT grass but lie inside the pitch area (per-row span of grass); thin white lines are opened away */
  function playerMask(grass, w, h, ignoreTop) {
    const fg = new Uint8Array(w * h), y0 = Math.round(h * (ignoreTop || 0)), span = new Int32Array(h * 2).fill(-1);
    for (let y = y0; y < h; y++) {
      let n = 0, xl = -1, xr = -1;
      for (let x = 0; x < w; x++) if (grass[y * w + x]) { n++; if (xl < 0) xl = x; xr = x; }
      if (n > w * 0.12) { span[y * 2] = xl; span[y * 2 + 1] = xr; }
    }
    for (let y = y0; y < h; y++) { const xl = span[y * 2], xr = span[y * 2 + 1]; if (xl < 0) continue; for (let x = xl; x <= xr; x++) if (!grass[y * w + x]) fg[y * w + x] = 1; }
    return { mask: dilate(erode(fg, w, h), w, h), span };
  }
  function findBall(rgba, w, h, span, H, Hinv, prev, dt, ignoreTop, grass) {    // small, near-white, round blob on the pitch
    const m = new Uint8Array(w * h), y0 = Math.round(h * (ignoreTop || 0));
    for (let y = y0; y < h; y++) { const xl = span[y * 2], xr = span[y * 2 + 1]; if (xl < 0) continue; for (let x = xl; x <= xr; x++) { const p = y * w + x, r = rgba[p * 4], g = rgba[p * 4 + 1], b = rgba[p * 4 + 2], mn = Math.min(r, g, b); if (mn > 175 && Math.max(r, g, b) - mn < 50) m[p] = 1; } }
    let best = null;
    for (const c of components(m, w, h, 3)) {
      const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1, cx = (c.x0 + c.x1) / 2, cy = (c.y0 + c.y1) / 2, [px, py] = applyH(H, cx, cy);
      if (!isFinite(px) || px < -3 || px > PW + 3 || py < -3 || py > PH + 3) continue;
      const k = personScale(Hinv, px, py); if (!(k > 1)) continue;
      const big = Math.max(bw, bh), small = Math.min(bw, bh);
      if (big > 0.9 * k || big < Math.max(2, 0.09 * k) || big / small > 2.2 || c.area / (bw * bh) < 0.45) continue;
      if (grass) {                                                        // isolated: surrounded by grass, so not a line crossing or a boot
        const rr = big * 1.2 + 2, cx0 = (c.x0 + c.x1) / 2, cy0 = (c.y0 + c.y1) / 2; let ok = 0;
        for (let a = 0; a < 8; a++) { const x = Math.round(cx0 + rr * Math.cos(a * Math.PI / 4)), y = Math.round(cy0 + rr * Math.sin(a * Math.PI / 4)); if (x >= 0 && y >= 0 && x < w && y < h && grass[y * w + x]) ok++; }
        if (ok < 7) continue;
      }
      let score = c.area; if (prev) { const dd = Math.hypot(px - prev.x, py - prev.y); if (dd > 40 * dt + 3) continue; score += 200 / (1 + dd); }
      if (!best || score > best.score) best = { x: px, y: py, score };
    }
    return best;
  }

  /* ---------- camera motion (pan) between two frames ---------- */
  function toGray(rgba, w, h, f) {                    // box-downsample by integer factor f
    const gw = Math.floor(w / f), gh = Math.floor(h / f), g = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let s = 0; for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) { const p = ((y * f + j) * w + x * f + i) * 4; s += 0.3 * rgba[p] + 0.59 * rgba[p + 1] + 0.11 * rgba[p + 2]; } g[y * gw + x] = s / (f * f); }
    return { g, w: gw, h: gh };
  }
  function blockShifts(A, B, bx, by, bs, cx, cy, R, step) {   // best (dx,dy) per block for content moving A -> B
    const out = [];
    for (let j = 0; j < by.length; j++) for (let i = 0; i < bx.length; i++) {
      const x0 = bx[i], y0 = by[j]; let mean = 0, v = 0, cnt = 0;
      for (let y = 0; y < bs; y += step) for (let x = 0; x < bs; x += step) { mean += A.g[(y0 + y) * A.w + x0 + x]; cnt++; }
      mean /= cnt; for (let y = 0; y < bs; y += step) for (let x = 0; x < bs; x += step) v += (A.g[(y0 + y) * A.w + x0 + x] - mean) ** 2; v /= cnt;
      if (v < 25) continue;                                             // too flat to match
      let best = 1e18, bdx = 0, bdy = 0, sum = 0, n = 0;
      for (let dy = cy - R; dy <= cy + R; dy++) for (let dx = cx - R; dx <= cx + R; dx++) {
        if (x0 + dx < 0 || y0 + dy < 0 || x0 + dx + bs > B.w || y0 + dy + bs > B.h) continue;
        let sad = 0; for (let y = 0; y < bs; y += step) { const ra = (y0 + y) * A.w + x0, rb = (y0 + y + dy) * B.w + x0 + dx; for (let x = 0; x < bs; x += step) sad += Math.abs(A.g[ra + x] - B.g[rb + x]); }
        sum += sad; n++; if (sad < best) { best = sad; bdx = dx; bdy = dy; }
      }
      if (n && best < 0.6 * (sum / n)) out.push([bdx, bdy]);            // keep distinctive matches only
    }
    return out;
  }
  const median = a => { const b = a.slice().sort((x, y) => x - y); return b[b.length >> 1]; };
  function cameraShift(prevRGBA, rgba, w, h) {         // coarse (1/4) then fine (1/2); returns [dx,dy] in pixels of w, plus how many blocks agreed
    const grid = (gw, gh, bs) => { const x = [], y = []; for (let v = Math.round(gw * 0.06); v + bs < gw * 0.94; v += bs) x.push(v); for (let v = Math.round(gh * 0.18); v + bs < gh * 0.9; v += bs) y.push(v); return [x, y]; };
    const c1 = 4, A1 = toGray(prevRGBA, w, h, c1), B1 = toGray(rgba, w, h, c1), [bx1, by1] = grid(A1.w, A1.h, 24);
    const s1 = blockShifts(A1, B1, bx1, by1, 24, 0, 0, 14, 2);
    if (s1.length < 3) return { dx: 0, dy: 0, n: s1.length };
    const dx1 = median(s1.map(s => s[0])), dy1 = median(s1.map(s => s[1]));
    const A2 = toGray(prevRGBA, w, h, 2), B2 = toGray(rgba, w, h, 2), [bx2, by2] = grid(A2.w, A2.h, 40);
    const s2 = blockShifts(A2, B2, bx2, by2, 40, dx1 * 2, dy1 * 2, 3, 2);
    if (s2.length < 3) return { dx: dx1 * c1, dy: dy1 * c1, n: s1.length };
    return { dx: median(s2.map(s => s[0])) * 2, dy: median(s2.map(s => s[1])) * 2, n: s2.length };
  }
  function mul3(a, b) { const o = new Array(9); for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]; return o; }
  const shiftMat = (sx, sy) => [1, 0, sx, 0, 1, sy, 0, 0, 1];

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

  /* detsByFrame: [{t, dets:[{x,y,col}], ball?:{x,y}}] -> tracking.json contract */
  function buildTracking(detsByFrame, fps, opt) {
    const o = Object.assign({ maxSpeed: 11, hold: 5, minLife: 3 }, opt || {});
    const all = []; detsByFrame.forEach(f => f.dets.forEach(d => all.push(d)));
    if (all.length < 2) throw new Error("No players were detected. Check the calibration points, the start time and the camera setting.");
    const lab = kmeans2(all.map(d => d.col)); let k = 0; detsByFrame.forEach(f => f.dets.forEach(d => { d.team = lab[k++]; }));
    const gate = o.maxSpeed / fps + 1.0, tracks = [[], []];
    detsByFrame.forEach((f, fi) => {
      for (const team of [0, 1]) {
        const ds = f.dets.filter(d => d.team === team), active = tracks[team].filter(t => fi - t.last <= o.hold);
        const pred = active.map(t => ({ x: t.x + t.vx * (fi - t.last), y: t.y + t.vy * (fi - t.last) }));
        const { pairs, freeDets } = assign(pred, ds, gate);
        for (const [ti, di] of pairs) {
          const t = active[ti], d = ds[di], gap = fi - t.last;
          t.vx = 0.5 * t.vx + 0.5 * (d.x - t.x) / gap; t.vy = 0.5 * t.vy + 0.5 * (d.y - t.y) / gap;
          t.x = d.x; t.y = d.y; t.last = fi; t.life++; t.hist.push([fi, d.x, d.y]);
        }
        for (const di of freeDets) { const d = ds[di]; tracks[team].push({ x: d.x, y: d.y, vx: 0, vy: 0, first: fi, last: fi, life: 1, hist: [[fi, d.x, d.y]], team }); }
      }
    });
    // ids: reuse 1..11 per team for tracks that do not overlap in time, so at most 11 per team are ever shown at once
    const frames = detsByFrame.map(f => ({ t: Math.round(f.t * 1000) / 1000, players: [] })), used = [0, 0], dropped = [0, 0];
    for (const team of [0, 1]) {
      const free = new Array(11).fill(-1), list = tracks[team].filter(t => t.life >= o.minLife).sort((a, b) => a.first - b.first);
      for (const t of list) {
        let slot = free.findIndex(end => end < t.first);
        if (slot < 0) { dropped[team]++; continue; }
        free[slot] = t.last; used[team]++;
        const id = team * 11 + slot + 1, h = t.hist, r2 = v => Math.round(v * 100) / 100;
        for (let i = 0; i < h.length; i++) {
          frames[h[i][0]].players.push({ id, team, x: r2(h[i][1]), y: r2(h[i][2]) });
          if (i + 1 < h.length) for (let g = h[i][0] + 1; g < h[i + 1][0]; g++) { const u = (g - h[i][0]) / (h[i + 1][0] - h[i][0]); frames[g].players.push({ id, team, x: r2(h[i][1] + (h[i + 1][1] - h[i][1]) * u), y: r2(h[i][2] + (h[i + 1][2] - h[i][2]) * u) }); }
        }
      }
    }
    // ball: keep only detections that agree with another one within 3 frames, then fill short gaps
    const bs = detsByFrame.map((f, i) => f.ball && { i, x: f.ball.x, y: f.ball.y }).filter(Boolean);
    const okBall = new Set(bs.filter(a => bs.some(b => b !== a && Math.abs(b.i - a.i) <= 3 && Math.hypot(a.x - b.x, a.y - b.y) <= 40 * Math.abs(b.i - a.i) / fps + 3)).map(a => a.i));
    detsByFrame.forEach((f, i) => { if (f.ball && !okBall.has(i)) f.ball = null; });
    let ballN = 0, last = -1;
    detsByFrame.forEach((f, i) => {
      if (f.ball) { frames[i].ball = { x: Math.round(f.ball.x * 100) / 100, y: Math.round(f.ball.y * 100) / 100 }; ballN++;
        if (last >= 0 && i - last > 1 && i - last <= 4) for (let g = last + 1; g < i; g++) { const u = (g - last) / (i - last), a = frames[last].ball, b = frames[i].ball; frames[g].ball = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u }; }
        last = i; }
    });
    const clean = frames.filter(f => f.players.length || f.ball);
    return { fps, source: "browser video tracker (experimental)", frames: clean, stats: { detections: all.length, frames: frames.length, tracks: used, dropped, ballFrames: ballN } };
  }

  /* ---------- browser driver ---------- */
  function seek(video, t) {
    return new Promise((res, rej) => {
      const ok = () => { video.removeEventListener("seeked", ok); video.removeEventListener("error", bad); res(); };
      const bad = () => { video.removeEventListener("seeked", ok); video.removeEventListener("error", bad); rej(new Error("Video seek failed")); };
      video.addEventListener("seeked", ok); video.addEventListener("error", bad); video.currentTime = t;
    });
  }
  /* clicks: 4 [x,y] in video pixels at the START frame. opt: {points:[feature names] | set, start, length, fps, width, camera:'pan'|'fixed', detector:'colour'|'background', ignoreTop, thr, onProgress, cancel} */
  async function run(video, clicks, opt) {
    const o = Object.assign({ set: "pitch", points: null, start: 0, length: 20, fps: 6, width: 960, camera: "pan", detector: "colour", ignoreTop: 0.12, thr: 38, onProgress() {}, cancel: { v: false } }, opt || {});
    if (o.camera === "pan") o.detector = "colour";                      // background model cannot work while the view moves
    const w = o.width, h = Math.round(w * video.videoHeight / video.videoWidth), sc = w / video.videoWidth;
    const cv = document.createElement("canvas"); cv.width = w; cv.height = h; const cx = cv.getContext("2d", { willReadFrequently: true });
    const world = o.points ? o.points.map(n => FEATURES[n]) : LANDMARKS[o.set].pts;
    const H0 = homography(clicks.map(p => [p[0] * sc, p[1] * sc]), world);
    const dur = Math.min(o.length, Math.max(0.5, video.duration - o.start)), n = Math.max(2, Math.floor(dur * o.fps));
    const grab = async t => { await seek(video, t); cx.drawImage(video, 0, 0, w, h); return cx.getImageData(0, 0, w, h).data.slice(); };
    let bg = null;
    if (o.detector === "background") {
      const sample = [], ns = Math.min(15, n);
      for (let i = 0; i < ns; i++) { if (o.cancel.v) throw new Error("Cancelled"); sample.push(await grab(o.start + (dur * i) / ns)); o.onProgress(0.1 * (i + 1) / ns, "Building background"); }
      bg = medianBackground(sample, w, h);
    }
    const out = []; let prev = null, sx = 0, sy = 0, ball = null, lostBall = 0, weak = 0;
    for (let i = 0; i < n; i++) {
      if (o.cancel.v) throw new Error("Cancelled");
      const px = await grab(o.start + i / o.fps);
      if (prev && o.camera === "pan") { const m = cameraShift(prev, px, w, h); if (m.n < 3) weak++; sx -= m.dx; sy -= m.dy; }   // frame-t point p lies at p + (sx,sy) in frame 0
      prev = px;
      const T = shiftMat(sx, sy), H = mul3(H0, T), Hinv = invert3(H);
      let dets, b = null;
      if (o.detector === "background") dets = detect(px, bg, w, h, H, Hinv, { thr: o.thr });
      else {
        const gm = grassMask(px, w, h), { mask, span } = playerMask(gm, w, h, o.ignoreTop);
        dets = detectMask(px, mask, w, h, H, Hinv, { minArea: 12 });
        b = findBall(px, w, h, span, H, Hinv, ball, 1 / o.fps, o.ignoreTop, gm);
        if (b) { ball = b; lostBall = 0; } else if (++lostBall > 4) ball = null;
      }
      out.push({ t: i / o.fps, dets, ball: b });
      o.onProgress(0.1 + 0.87 * (i + 1) / n, "Frame " + (i + 1) + " of " + n);
    }
    o.onProgress(0.98, "Building tracks");
    const res = buildTracking(out, o.fps); res.stats.weakCameraFrames = weak; return res;
  }

  const VT = { LANDMARKS, FEATURES, grassMask, playerMask, findBall, cameraShift, mul3, detectMask, homography, applyH, invert3, medianBackground, foreground, components, personScale, detect, kmeans2, assign, buildTracking, run };
  if (typeof module !== "undefined" && module.exports) module.exports = VT; else root.VT = VT;
})(typeof window !== "undefined" ? window : globalThis);
