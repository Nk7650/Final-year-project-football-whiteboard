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
    const raw = components(mask, w, h, 3), dets = [], used = new Set(), comps = [];
    // a green (grass-coloured) shirt leaves a head blob above a legs blob: join aligned pairs that are close enough to be one body
    const kAt = c => { const [px, py] = applyH(H, (c.x0 + c.x1) / 2, c.y1); return isFinite(px) ? personScale(Hinv, Math.min(PW, Math.max(0, px)), Math.min(PH, Math.max(0, py))) : 0; };
    raw.forEach(c => { c.k = kAt(c); c.cx = (c.x0 + c.x1) / 2; });
    raw.forEach((a, ia) => {
      if (used.has(ia) || !(a.k > 1)) return;
      const bwA = a.x1 - a.x0 + 1, bhA = a.y1 - a.y0 + 1; if (bwA > 0.6 * a.k || bhA > 0.7 * a.k) return;                       // only small blobs (heads) look for a body below
      let best = -1, bg = 1e9;
      raw.forEach((b, ib) => { if (ib === ia || used.has(ib)) return; const gap = b.y0 - a.y1 - 1; if (gap < -3 || gap > 1.0 * b.k || Math.abs(b.cx - a.cx) > 0.3 * b.k) return; if ((b.y1 - b.y0 + 1) < 0.3 * b.k) return; if (gap < bg) { bg = gap; best = ib; } });
      if (best >= 0) { const b = raw[best], m = { x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1), y0: a.y0, y1: b.y1, area: a.area + b.area, filled: true }; m.area += Math.max(0, b.y0 - a.y1 - 1) * (m.x1 - m.x0 + 1) * 0.7; used.add(ia); used.add(best); comps.push(m); }
    });
    raw.forEach((c, i) => { if (!used.has(i)) comps.push(c); });
    for (const c of comps) {
      const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1, fx = (c.x0 + c.x1) / 2, fy = c.y1;
      if (c.y1 >= h - 2) continue;                                                            // feet cut off by the bottom of the frame
      const [px, py] = applyH(H, fx, fy);
      if (!isFinite(px) || px < -3 || px > PW + 3 || py < -3 || py > PH + 3) continue;       // off the pitch
      const k = personScale(Hinv, px, py);
      if (!(k > 1)) continue;
      if ((c.x0 <= 1 || c.x1 >= w - 2) && bw < 0.45 * k) continue;                            // person cut by the side of the frame
      if (bh < 1.15 * k || bh > 2.7 * k || bw < 0.15 * k || bw > 3.2 * k) continue;           // wrong size for a person (a whole body is about 1.8 m tall)
      if (c.area / (bw * bh) < 0.28 || c.area / Math.max(bw, bh) < 0.17 * k) continue;      // thin strokes (pitch lines, crossings) are not people
      const n = Math.max(1, Math.min(3, Math.round(bw / (0.65 * k)))), edge = c.x0 < w * 0.04 || c.x1 > w * 0.96 || c.y0 < h * 0.04 || c.y1 > h * 0.96;
      for (let i = 0; i < n; i++) {
        const sx0 = Math.round(c.x0 + (bw * i) / n), sx1 = Math.round(c.x0 + (bw * (i + 1)) / n) - 1, cx = (sx0 + sx1) / 2;
        const [qx, qy] = applyH(H, cx, c.y1);
        const col = shirtColour(rgba, mask, w, sx0, sx1, c.y0, c.y1, c.filled);
        if (col) dets.push({ x: qx, y: qy, col, fx: cx, fy: c.y1, bw, bh, edge });
      }
    }
    return dets;
  }

  /* ---------- colour detector (works while the camera moves) ----------
   * A pixel inside the pitch counts as "player" if it is not grass-green (any shirt colour, skin, hair, boots, shorts),
   * OR it is green but clearly a different green from the grass in its row (green kits). A vertical closing then bridges
   * a green shirt that sits between a head and legs, so the whole body becomes one blob. */
  function grassMask(rgba, w, h) {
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
  function closeVertical(m, w, h, d) {                 // fill vertical gaps of up to 2d pixels
    if (d < 1) return m;
    const up = new Uint8Array(w * h), out = new Uint8Array(w * h);
    for (let x = 0; x < w; x++) {
      let last = -1e9;                                  // dilate: mark pixels within d of a set pixel
      for (let y = 0; y < h; y++) { if (m[y * w + x]) last = y; if (y - last <= d) up[y * w + x] = 1; }
      last = 1e9; for (let y = h - 1; y >= 0; y--) { if (m[y * w + x]) last = y; if (last - y <= d) up[y * w + x] = 1; }
    }
    for (let x = 0; x < w; x++) {                       // erode the dilated mask by d
      let lastZero = -1e9; const dist = new Int32Array(h);
      for (let y = 0; y < h; y++) { if (!up[y * w + x]) lastZero = y; dist[y] = y - lastZero; }
      lastZero = 1e9; for (let y = h - 1; y >= 0; y--) { if (!up[y * w + x]) lastZero = y; dist[y] = Math.min(dist[y], lastZero - y); }
      for (let y = 0; y < h; y++) if (dist[y] > d) out[y * w + x] = 1;
    }
    return out;
  }
  function shiftH(m, w, h, r, grow) {                  // 1-D horizontal dilate (grow) or erode by r pixels
    if (r < 1) return m; const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      let last = -1e9; const row = y * w;
      if (grow) { for (let x = 0; x < w; x++) { if (m[row + x]) last = x; if (x - last <= r) out[row + x] = 1; } last = 1e9; for (let x = w - 1; x >= 0; x--) { if (m[row + x]) last = x; if (last - x <= r) out[row + x] = 1; } }
      else { let lz = -1e9; const d = new Int32Array(w); for (let x = 0; x < w; x++) { if (!m[row + x]) lz = x; d[x] = x - lz; } lz = 1e9; for (let x = w - 1; x >= 0; x--) { if (!m[row + x]) lz = x; d[x] = Math.min(d[x], lz - x); } for (let x = 0; x < w; x++) if (d[x] > r) out[row + x] = 1; }
    }
    return out;
  }
  function closeBox(m, w, h, dv, dh) { return shiftH(closeVertical(shiftH(m, w, h, dh, true), w, h, dv), w, h, dh, false); }
  function playerMask(grass, w, h, ignoreTop, rgba, opt) {
    opt = opt || {};
    const fg = new Uint8Array(w * h), y0 = Math.round(h * (ignoreTop || 0)), span = new Int32Array(h * 2).fill(-1);
    for (let y = y0; y < h; y++) {
      let n = 0, xl = -1, xr = -1, sr = 0, sg = 0, sb = 0;
      for (let x = 0; x < w; x++) { const p = y * w + x; if (grass[p]) { n++; if (xl < 0) xl = x; xr = x; if (rgba) { sr += rgba[p * 4]; sg += rgba[p * 4 + 1]; sb += rgba[p * 4 + 2]; } } }
      if (n > w * 0.12) {
        span[y * 2] = xl; span[y * 2 + 1] = xr;
        const mr = sr / n, mg = sg / n, mb = sb / n;
        for (let x = xl; x <= xr; x++) {
          const p = y * w + x;
          if (!grass[p]) fg[p] = 1;
          else if (rgba && Math.max(Math.abs(rgba[p * 4] - mr), Math.abs(rgba[p * 4 + 1] - mg), Math.abs(rgba[p * 4 + 2] - mb)) > (opt.devThr || 42)) fg[p] = 1;   // a different green
        }
      }
    }
    let m = closeBox(fg, w, h, opt.closeD === undefined ? 3 : opt.closeD, opt.closeH === undefined ? 1 : opt.closeH);
    if (opt.open) m = dilate(erode(m, w, h), w, h);     // only when players are wide enough to survive it
    return { mask: m, span };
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
        const rr = big * 1.2 + 2; let ok = 0;
        for (let a = 0; a < 8; a++) { const x = Math.round(cx + rr * Math.cos(a * Math.PI / 4)), y = Math.round(cy + rr * Math.sin(a * Math.PI / 4)); if (x >= 0 && y >= 0 && x < w && y < h && grass[y * w + x]) ok++; }
        if (ok < 7) continue;
      }
      let score = c.area; if (prev) { const dd = Math.hypot(px - prev.x, py - prev.y); if (dd > 40 * dt + 3) continue; score += 200 / (1 + dd); }
      if (!best || score > best.score) best = { x: px, y: py, score };
    }
    return best;
  }

  /* ---------- camera motion between two frames: pan + zoom ---------- */
  function toGray(rgba, w, h, f) {                    // box-downsample by integer factor f
    const gw = Math.floor(w / f), gh = Math.floor(h / f), g = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let s = 0; for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) { const p = ((y * f + j) * w + x * f + i) * 4; s += 0.3 * rgba[p] + 0.59 * rgba[p + 1] + 0.11 * rgba[p + 2]; } g[y * gw + x] = s / (f * f); }
    return { g, w: gw, h: gh };
  }
  /* block matching: for each textured block of A find where it went in B, searching +-R around pred(centre) */
  function matchBlocks(A, B, bx, by, bs, pred, R, step) {
    const out = [];
    for (let j = 0; j < by.length; j++) for (let i = 0; i < bx.length; i++) {
      const x0 = bx[i], y0 = by[j], cx = x0 + bs / 2, cy = y0 + bs / 2; let mean = 0, v = 0, cnt = 0;
      for (let y = 0; y < bs; y += step) for (let x = 0; x < bs; x += step) { mean += A.g[(y0 + y) * A.w + x0 + x]; cnt++; }
      mean /= cnt; for (let y = 0; y < bs; y += step) for (let x = 0; x < bs; x += step) v += (A.g[(y0 + y) * A.w + x0 + x] - mean) ** 2; v /= cnt;
      if (v < 25) continue;                                             // too flat to match
      const [pxx, pyy] = pred(cx, cy), ox = Math.round(pxx), oy = Math.round(pyy);
      let best = 1e18, bdx = 0, bdy = 0, sum = 0, n = 0;
      for (let dy = oy - R; dy <= oy + R; dy++) for (let dx = ox - R; dx <= ox + R; dx++) {
        if (x0 + dx < 0 || y0 + dy < 0 || x0 + dx + bs > B.w || y0 + dy + bs > B.h) continue;
        let sad = 0; for (let y = 0; y < bs; y += step) { const ra = (y0 + y) * A.w + x0, rb = (y0 + y + dy) * B.w + x0 + dx; for (let x = 0; x < bs; x += step) sad += Math.abs(A.g[ra + x] - B.g[rb + x]); }
        sum += sad; n++; if (sad < best) { best = sad; bdx = dx; bdy = dy; }
      }
      if (n && best < 0.6 * (sum / n)) out.push({ cx, cy, dx: bdx, dy: bdy });   // keep distinctive matches only
    }
    return out;
  }
  /* robust fit of  d(q) = t + a (q - c)  (translation + zoom) to the block matches */
  function fitSim(ms, c) {
    let keep = ms, th = null;
    for (let it = 0; it < 4 && keep.length >= 3; it++) {
      let N = keep.length, sx = 0, sy = 0, sdx = 0, sdy = 0, sq = 0, sb = 0;
      for (const m of keep) { const ux = m.cx - c[0], uy = m.cy - c[1]; sx += ux; sy += uy; sdx += m.dx; sdy += m.dy; sq += ux * ux + uy * uy; sb += ux * m.dx + uy * m.dy; }
      try { const r = solveLinear([[N, 0, sx], [0, N, sy], [sx, sy, sq]], [sdx, sdy, sb]); th = { tx: r[0], ty: r[1], a: r[2] }; } catch (e) { th = { tx: sdx / N, ty: sdy / N, a: 0 }; }
      const res = ms.map(m => Math.hypot(m.dx - th.tx - th.a * (m.cx - c[0]), m.dy - th.ty - th.a * (m.cy - c[1])));
      const med = median(res.slice()), lim = Math.max(1.2, 2.5 * med);
      keep = ms.filter((_, i) => res[i] <= lim);
    }
    if (!th) return null;
    const res = keep.map(m => Math.hypot(m.dx - th.tx - th.a * (m.cx - c[0]), m.dy - th.ty - th.a * (m.cy - c[1])));
    return { tx: th.tx, ty: th.ty, a: th.a, n: keep.length, resid: res.length ? median(res.slice()) : 99 };
  }
  const median = a => { const b = a.slice().sort((x, y) => x - y); return b[b.length >> 1]; };
  function cameraMotion(prevRGBA, rgba, w, h) {         // returns {ok, s, tx, ty, n, resid} mapping previous-frame points to this frame: q' = s(q-c)+c+t
    const grid = (gw, gh, bs) => { const x = [], y = []; for (let v = Math.round(gw * 0.06); v + bs < gw * 0.94; v += bs) x.push(v); for (let v = Math.round(gh * 0.18); v + bs < gh * 0.9; v += bs) y.push(v); return [x, y]; };
    const A1 = toGray(prevRGBA, w, h, 4), B1 = toGray(rgba, w, h, 4), [bx1, by1] = grid(A1.w, A1.h, 24);
    const m1 = matchBlocks(A1, B1, bx1, by1, 24, () => [0, 0], 14, 2), c1 = [A1.w / 2, A1.h / 2];
    const f1 = m1.length >= 3 ? fitSim(m1, c1) : null;
    if (!f1) return { ok: false, s: 1, tx: 0, ty: 0, n: m1.length, resid: 99 };
    const A2 = toGray(prevRGBA, w, h, 2), B2 = toGray(rgba, w, h, 2), [bx2, by2] = grid(A2.w, A2.h, 40), c2 = [A2.w / 2, A2.h / 2];
    const m2 = matchBlocks(A2, B2, bx2, by2, 40, (cx, cy) => [2 * f1.tx + f1.a * (cx - c2[0]), 2 * f1.ty + f1.a * (cy - c2[1])], 3, 2);
    const f2 = m2.length >= 3 ? fitSim(m2, c2) : null;
    if (!f2) return { ok: true, s: 1 + f1.a, tx: f1.tx * 4, ty: f1.ty * 4, n: f1.n, resid: f1.resid * 4 };
    return { ok: true, s: 1 + f2.a, tx: f2.tx * 2, ty: f2.ty * 2, n: f2.n, resid: f2.resid * 2 };
  }
  function mul3(a, b) { const o = new Array(9); for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]; return o; }
  /* matrix taking a point of the CURRENT frame to the PREVIOUS frame, from cameraMotion output */
  function motionMat(m, w, h) { const cx = w / 2, cy = h / 2, s = m.s; return [1 / s, 0, cx - (cx + m.tx) / s, 0, 1 / s, cy - (cy + m.ty) / s, 0, 0, 1]; }

  function shirtColour(rgba, mask, w, x0, x1, y0, y1, all) {  // kit colour of the torso band: not skin, not dark, the saturated half
    const ty0 = Math.round(y0 + (y1 - y0) * 0.14), ty1 = Math.round(y0 + (y1 - y0) * 0.5), qx = Math.round((x1 - x0) * 0.2), xa = all ? x0 + qx : x0, xb = all ? x1 - qx : x1, px = [];
    for (let y = ty0; y <= ty1; y++) for (let x = xa; x <= xb; x++) { const p = y * w + x; if (all || mask[p]) px.push([rgba[p * 4], rgba[p * 4 + 1], rgba[p * 4 + 2]]); }
    if (px.length < 3) return null;
    const skin = c => c[0] > c[1] + 8 && c[1] > c[2] && c[0] - c[2] > 30 && c[0] > 120 && c[0] < 250 && c[1] > 70 && c[0] - c[1] < 70, dark = c => Math.max(c[0], c[1], c[2]) <= 45;
    let sel = px.filter(c => !skin(c) && !dark(c)); if (sel.length < px.length * 0.15) sel = px;
    const ch = c => Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]), mch = median(sel.map(ch)); sel = sel.filter(c => ch(c) >= mch);
    return [0, 1, 2].map(k => median(sel.map(c => c[k])));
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

  /* ---------- tracking: all detections -> tracks -> teams, keepers, referees ---------- */
  const cdist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const toHex = c => "#" + c.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
  function kmeansW(pts, wts, k) {                        // weighted k-means, deterministic farthest-point start
    let s0 = 0; wts.forEach((v, i) => { if (v > wts[s0]) s0 = i; });                  // seed 1: the longest-lived track (an outlier cannot win this)
    const cs = [pts[s0].slice()];
    while (cs.length < k) { let bi = 0, bd = -1; pts.forEach((p, i) => { const d = Math.min(...cs.map(c => cdist(p, c))) * Math.sqrt(wts[i]); if (d > bd) { bd = d; bi = i; } }); cs.push(pts[bi].slice()); }
    let lab = new Array(pts.length).fill(0);
    for (let it = 0; it < 40; it++) {
      const nl = pts.map(p => { let b = 0, bd = 1e9; cs.forEach((c, i) => { const d = cdist(p, c); if (d < bd) { bd = d; b = i; } }); return b; });
      for (let i = 0; i < k; i++) { let sw = 0; const s = [0, 0, 0]; pts.forEach((p, j) => { if (nl[j] === i) { sw += wts[j]; for (let c = 0; c < 3; c++) s[c] += p[c] * wts[j]; } }); if (sw) cs[i] = s.map(v => v / sw); }
      if (nl.every((v, j) => v === lab[j])) break; lab = nl;
    }
    return { lab, cs };
  }
  const trackMedianColour = t => [0, 1, 2].map(c => median(t.cols.map(v => v[c])));

  /* detsByFrame: [{t, dets:[{x,y,col,edge}], ball?:{x,y}}] -> tracking.json contract.
   * Steps: 1 follow every detection with position AND colour; 2 colour-cluster whole tracks into two teams;
   * 3 tracks whose colour fits neither team are goalkeepers (near a goal line) or referees (dropped). */
  function buildTracking(detsByFrame, fps, opt) {
    const o = Object.assign({ maxSpeed: 11, holdSec: 1.2, minLife: 3, coastSec: 0.5, colourGate: 140 }, opt || {});
    const nDet = detsByFrame.reduce((s, f) => s + f.dets.length, 0);
    if (nDet < 2) throw new Error("No players were detected. Check the calibration points, the start time and the camera setting.");
    const hold = Math.max(3, Math.round(o.holdSec * fps)), tracks = [];
    detsByFrame.forEach((f, fi) => {
      const active = tracks.filter(t => fi - t.last <= hold), pairs = [];
      active.forEach((t, ti) => { const gap = fi - t.last, px = t.x + Math.max(-3, Math.min(3, t.vx * gap)), py = t.y + Math.max(-3, Math.min(3, t.vy * gap)), gate = o.maxSpeed * gap / fps + 1.0;
        f.dets.forEach((d, di) => { const dist = Math.hypot(px - d.x, py - d.y), cd = cdist(t.col, d.col); if (dist <= gate && cd <= o.colourGate) pairs.push([dist + 0.05 * cd, ti, di]); }); });
      pairs.sort((a, b) => a[0] - b[0]);
      const tu = new Set(), du = new Set();
      for (const [, ti, di] of pairs) {
        if (tu.has(ti) || du.has(di)) continue; tu.add(ti); du.add(di);
        const t = active[ti], d = f.dets[di], gap = fi - t.last;
        t.vx = 0.5 * t.vx + 0.5 * (d.x - t.x) / gap; t.vy = 0.5 * t.vy + 0.5 * (d.y - t.y) / gap;
        t.x = d.x; t.y = d.y; t.last = fi; t.life++; t.hist.push([fi, d.x, d.y]); t.cols.push(d.col); t.col = t.col.map((v, c) => v * 0.8 + d.col[c] * 0.2); t.exited = !!d.edge;
      }
      f.dets.forEach((d, di) => { if (!du.has(di)) tracks.push({ x: d.x, y: d.y, vx: 0, vy: 0, first: fi, last: fi, life: 1, hist: [[fi, d.x, d.y]], cols: [d.col], col: d.col.slice(), exited: !!d.edge }); });
    });
    const real = tracks.filter(t => t.life >= o.minLife);
    if (real.length < 2) throw new Error("Players were seen but could not be followed. Try a steadier part of the video, or a shorter length.");
    // teams: two clusters of track colours (weighted by how long each track lasts)
    real.forEach(t => { t.med = trackMedianColour(t); });
    const K = real.length >= 5 ? 3 : 2, km = kmeansW(real.map(t => t.med), real.map(t => t.life), K);
    const wt = km.cs.map((_, i) => real.reduce((s, t, j) => s + (km.lab[j] === i ? t.life : 0), 0)), order = wt.map((v, i) => i).sort((a, b) => wt[b] - wt[a]), main = order.slice(0, 2), teamOf = {};
    km.cs.forEach((c, i) => {                                                      // two heaviest colour groups are the teams; a small far group is a referee/keeper
      if (main.includes(i)) { teamOf[i] = [main.indexOf(i), "player"]; return; }
      const d = main.map(m => cdist(c, km.cs[m])), j = d[0] <= d[1] ? 0 : 1; teamOf[i] = d[j] < 90 ? [j, "player"] : [j, "other"];
    });
    real.forEach((t, i) => { [t.team, t.kind] = teamOf[km.lab[i]]; });
    const meanX = k => { const xs = real.filter(t => t.team === k && t.kind === "player").map(t => t.hist.reduce((s, h) => s + h[1], 0) / t.hist.length); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 52.5; };
    let keepers = 0, referees = 0;
    for (const t of real) {
      if (t.kind !== "other") continue;
      const mx = t.hist.reduce((s, h) => s + h[1], 0) / t.hist.length, my = t.hist.reduce((s, h) => s + h[2], 0) / t.hist.length;
      const pathSpan = Math.hypot(Math.max(...t.hist.map(h => h[1])) - Math.min(...t.hist.map(h => h[1])), Math.max(...t.hist.map(h => h[2])) - Math.min(...t.hist.map(h => h[2])));
      if (t.life >= 6 && (mx < 20 || mx > 85) && my > 14 && my < 54) { t.kind = "keeper"; t.team = (mx < 52.5) === (meanX(0) < meanX(1)) ? 0 : 1; keepers++; }   // a keeper defends the goal on his team's side
      else { t.kind = "referee"; referees++; }
    }
    const keep = real.filter(t => t.kind === "player" || t.kind === "keeper");
    // smooth, coast briefly after a miss (unless the player walked out of the frame), reuse ids 1..11 per team
    const frames = detsByFrame.map(f => ({ t: Math.round(f.t * 1000) / 1000, players: [] })), r2 = v => Math.round(v * 100) / 100, coast = Math.round(o.coastSec * fps), dropped = [0, 0], used = [0, 0];
    for (const t of keep) {
      const h = t.hist.map(a => a.slice());
      for (let i = 1; i < h.length - 1; i++) if (h[i + 1][0] - h[i - 1][0] === 2) { h[i][1] = 0.25 * t.hist[i - 1][1] + 0.5 * t.hist[i][1] + 0.25 * t.hist[i + 1][1]; h[i][2] = 0.25 * t.hist[i - 1][2] + 0.5 * t.hist[i][2] + 0.25 * t.hist[i + 1][2]; }
      let x = h[h.length - 1][1], y = h[h.length - 1][2], f0 = h[h.length - 1][0]; const vx = t.vx, vy = t.vy;
      if (!t.exited) for (let c = 1; c <= coast && f0 + c < frames.length; c++) { const dec = Math.pow(0.8, c); x += vx * dec; y += vy * dec; h.push([f0 + c, x, y]); }
      t.out = h; t.end = h[h.length - 1][0];
    }
    for (const team of [0, 1]) {
      const free = new Array(11).fill(-1e9);
      for (const t of keep.filter(q => q.team === team).sort((a, b) => a.first - b.first)) {
        const slot = free.findIndex(end => end + 3 < t.first); if (slot < 0) { dropped[team]++; continue; }
        free[slot] = t.end; used[team]++; const id = team * 11 + slot + 1, h = t.out;
        for (let i = 0; i < h.length; i++) {
          frames[h[i][0]].players.push({ id, team, x: r2(h[i][1]), y: r2(h[i][2]) });
          if (i + 1 < h.length) for (let g = h[i][0] + 1; g < h[i + 1][0]; g++) { const u = (g - h[i][0]) / (h[i + 1][0] - h[i][0]); frames[g].players.push({ id, team, x: r2(h[i][1] + (h[i + 1][1] - h[i][1]) * u), y: r2(h[i][2] + (h[i + 1][2] - h[i][2]) * u) }); }
        }
      }
    }
    // ball: keep only detections that agree with another one within 3 frames, then fill short gaps
    const bs = detsByFrame.map((f, i) => f.ball && { i, x: f.ball.x, y: f.ball.y }).filter(Boolean);
    const okBall = new Set(bs.filter(a => bs.some(b => b !== a && Math.abs(b.i - a.i) <= 3 && Math.hypot(a.x - b.x, a.y - b.y) <= 40 * Math.abs(b.i - a.i) / fps + 3)).map(a => a.i));
    let ballN = 0, last = -1;
    detsByFrame.forEach((f, i) => {
      if (f.ball && okBall.has(i)) { frames[i].ball = { x: r2(f.ball.x), y: r2(f.ball.y) }; ballN++;
        if (last >= 0 && i - last > 1 && i - last <= 4) for (let g = last + 1; g < i; g++) { const u = (g - last) / (i - last), a = frames[last].ball, b = frames[i].ball; frames[g].ball = { x: r2(a.x + (b.x - a.x) * u), y: r2(a.y + (b.y - a.y) * u) }; }
        last = i; }
    });
    const clean = frames.filter(f => f.players.length || f.ball);
    const teamCol = [0, 1].map(k => { const ts = keep.filter(t => t.team === k && t.kind === "player"); return ts.length ? [0, 1, 2].map(c => median(ts.map(t => t.med[c]))) : null; });
    const refs = real.filter(t => t.kind === "referee"), refCol = refs.length ? [0, 1, 2].map(c => median(refs.map(t => t.med[c]))) : null;
    const counts = [0, 1].map(k => clean.map(f => f.players.filter(p => p.team === k).length));
    return { fps, source: "browser video tracker (experimental)", frames: clean,
      kits: teamCol.map(c => c ? toHex(c) : null), refereeKit: refCol ? toHex(refCol) : null,
      stats: { detections: nDet, frames: frames.length, tracks: used, dropped, keepers, referees, ballFrames: ballN, maxOnScreen: counts.map(a => Math.max(0, ...a)), avgOnScreen: counts.map(a => a.length ? Math.round(10 * a.reduce((s, v) => s + v, 0) / a.length) / 10 : 0) } };
  }

  /* ---------- browser driver ---------- */
  function seek(video, t) {
    return new Promise((res, rej) => {
      const ok = () => { video.removeEventListener("seeked", ok); video.removeEventListener("error", bad); res(); };
      const bad = () => { video.removeEventListener("seeked", ok); video.removeEventListener("error", bad); rej(new Error("Video seek failed")); };
      video.addEventListener("seeked", ok); video.addEventListener("error", bad); video.currentTime = t;
    });
  }
  /* clicks: 4 [x,y] in video pixels at the START frame.
   * opt: {points:[feature names] | set, start, length, fps, width, camera:'pan'|'fixed', detector:'colour'|'background', ignoreTop, thr, onProgress, cancel} */
  async function run(video, clicks, opt) {
    const o = Object.assign({ set: "pitch", points: null, start: 0, length: 15, fps: 10, width: 0, camera: "pan", detector: "colour", ignoreTop: 0.12, thr: 38, onProgress() {}, cancel: { v: false } }, opt || {});
    if (o.camera === "pan") o.detector = "colour";                      // a background model cannot work while the view moves
    const w = o.width || Math.min(1280, video.videoWidth), h = Math.round(w * video.videoHeight / video.videoWidth), sc = w / video.videoWidth;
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
    const out = []; let prev = null, C = [1, 0, 0, 0, 1, 0, 0, 0, 1], ball = null, lostBall = 0, weak = 0, cutAt = null, zoomMax = 1;
    for (let i = 0; i < n; i++) {
      if (o.cancel.v) throw new Error("Cancelled");
      const px = await grab(o.start + i / o.fps);
      if (prev && o.camera === "pan") {
        const m = cameraMotion(prev, px, w, h);
        if (!m.ok || m.s < 0.7 || m.s > 1.4 || m.resid > 8 || m.n < 3) { cutAt = Math.round((o.start + i / o.fps) * 10) / 10; break; }     // camera cut or a move too fast to follow
        if (m.n < 5) weak++;
        C = mul3(C, motionMat(m, w, h)); zoomMax = Math.max(zoomMax, 1 / Math.max(0.01, Math.hypot(C[0], C[3])), Math.hypot(C[0], C[3]));
      }
      prev = px;
      const H = mul3(H0, C), Hinv = invert3(H);
      let dets, b = null;
      if (o.detector === "background") dets = detect(px, bg, w, h, H, Hinv, { thr: o.thr });
      else {
        const kc = (() => { const [qx, qy] = applyH(H, w / 2, h * 0.7); return personScale(Hinv, Math.min(PW, Math.max(0, qx)), Math.min(PH, Math.max(0, qy))); })();
        const gm = grassMask(px, w, h), { mask, span } = playerMask(gm, w, h, o.ignoreTop, px, { closeD: 1, closeH: 1, open: kc >= 10 });
        dets = detectMask(px, mask, w, h, H, Hinv, { minArea: 12 });
        b = findBall(px, w, h, span, H, Hinv, ball, 1 / o.fps, o.ignoreTop, gm);
        if (b) { ball = b; lostBall = 0; } else if (++lostBall > 4) ball = null;
      }
      out.push({ t: i / o.fps, dets, ball: b });
      o.onProgress(0.05 + 0.9 * (i + 1) / n, "Frame " + (i + 1) + " of " + n);
    }
    o.onProgress(0.98, "Building tracks"); if (typeof window !== "undefined") window.__vtDets = out;
    const res = buildTracking(out, o.fps); res.stats.weakCameraFrames = weak; res.stats.cutAt = cutAt; res.stats.zoomMax = Math.round(zoomMax * 100) / 100; return res;
  }

  const VT = { LANDMARKS, FEATURES, homography, applyH, invert3, mul3, medianBackground, foreground, components, personScale, detect, detectMask, grassMask, playerMask, closeVertical, findBall, cameraMotion, motionMat, fitSim, matchBlocks, kmeans2, kmeansW, buildTracking, run };
  if (typeof module !== "undefined" && module.exports) module.exports = VT; else root.VT = VT;
})(typeof window !== "undefined" ? window : globalThis);
