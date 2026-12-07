"""Turn per-frame person detections into a clean tracking.json (numpy only, no OpenCV or YOLO).

Input: one entry per sampled frame, {"t": seconds, "dets": [{"x", "y", "col": [r,g,b], "edge": bool}], "ball": {"x","y"} | None}
with x, y already in pitch metres. Output: the tracking.json contract plus the kit colours found.

What it does (the same steps as web/videotrack.js):
  1. follow every detection with position AND colour, so players keep one identity
  2. split whole tracks into two teams by shirt colour
  3. a track that fits neither team is a goalkeeper (near a goal line, given to the team defending it) or a referee (left out)
  4. smooth, fill short misses, coast briefly after a miss (unless the player walked out of the frame)
  5. reuse ids 1-11 per team, so at most 11 per team are shown at once
  6. keep ball detections that agree with a neighbouring one, fill short gaps
"""
from __future__ import annotations

import numpy as np

PITCH_W, PITCH_H = 105.0, 68.0


def _cd(a, b) -> float:
    return float(np.linalg.norm(np.asarray(a, float) - np.asarray(b, float)))


def to_hex(c) -> str:
    return "#" + "".join(f"{int(max(0, min(255, round(v)))):02x}" for v in c)


def kit_colour(crop: np.ndarray, grass=None) -> list[float] | None:
    """Kit colour from a torso crop (H, W, 3, RGB).

    Drops pixels that look like the surrounding grass, skin and very dark pixels (hair, shadow); the median of what is
    left is the kit. If almost nothing is left the kit is grass-like (a green kit), so the median of everything is used.
    """
    px = crop.reshape(-1, 3).astype(float)
    if len(px) < 6:
        return None
    keep = np.ones(len(px), bool)
    if grass is not None:
        keep &= np.linalg.norm(px - np.asarray(grass, float), axis=1) > 40
    r, g, b = px[:, 0], px[:, 1], px[:, 2]
    skin = (r > g + 8) & (g > b) & (r - b > 30) & (r > 120) & (r < 250) & (g > 70) & (r - g < 70)
    keep &= ~skin
    keep &= px.max(axis=1) > 45
    sel = px[keep] if keep.mean() >= 0.15 else px
    chroma = sel.max(axis=1) - sel.min(axis=1)
    sel = sel[chroma >= np.median(chroma)]            # the kit is the saturated part; blur, shadow and shorts are not
    return np.median(sel, axis=0).tolist()


def _kmeans_w(pts: np.ndarray, w: np.ndarray, k: int = 2):
    s0 = int(np.argmax(w))
    cs = [pts[s0].copy()]
    while len(cs) < k:
        d = np.min([np.linalg.norm(pts - c, axis=1) for c in cs], axis=0) * np.sqrt(w)
        cs.append(pts[int(np.argmax(d))].copy())
    cs = np.asarray(cs)
    lab = np.zeros(len(pts), int)
    for _ in range(40):
        nl = np.argmin(np.linalg.norm(pts[:, None, :] - cs[None], axis=2), axis=1)
        for i in range(k):
            m = nl == i
            if m.any():
                cs[i] = np.average(pts[m], axis=0, weights=w[m])
        if np.array_equal(nl, lab):
            break
        lab = nl
    return lab, cs


def build_tracking(frames: list[dict], fps: float, max_speed: float = 11.0, hold_sec: float = 1.2, min_life: int = 3,
                   coast_sec: float = 0.5, colour_gate: float = 140.0) -> dict:
    n_det = sum(len(f["dets"]) for f in frames)
    if n_det < 2:
        raise ValueError("No players were detected. Check the calibration points, the start time and the camera setting.")
    hold = max(3, round(hold_sec * fps))
    tracks: list[dict] = []
    for fi, f in enumerate(frames):
        active = [t for t in tracks if fi - t["last"] <= hold]
        pairs = []
        for ti, t in enumerate(active):
            gap = fi - t["last"]
            px = t["x"] + np.clip(t["vx"] * gap, -3, 3)
            py = t["y"] + np.clip(t["vy"] * gap, -3, 3)
            gate = max_speed * gap / fps + 1.0
            for di, d in enumerate(f["dets"]):
                dist = float(np.hypot(px - d["x"], py - d["y"]))
                cd = _cd(t["col"], d["col"])
                if dist <= gate and cd <= colour_gate:
                    pairs.append((dist + 0.05 * cd, ti, di))
        pairs.sort()
        tu, du = set(), set()
        for _, ti, di in pairs:
            if ti in tu or di in du:
                continue
            tu.add(ti)
            du.add(di)
            t, d = active[ti], f["dets"][di]
            gap = fi - t["last"]
            t["vx"] = 0.5 * t["vx"] + 0.5 * (d["x"] - t["x"]) / gap
            t["vy"] = 0.5 * t["vy"] + 0.5 * (d["y"] - t["y"]) / gap
            t.update(x=d["x"], y=d["y"], last=fi, exited=bool(d.get("edge")))
            t["life"] += 1
            t["hist"].append([fi, d["x"], d["y"]])
            t["cols"].append(d["col"])
            t["col"] = [v * 0.8 + c * 0.2 for v, c in zip(t["col"], d["col"])]
        for di, d in enumerate(f["dets"]):
            if di not in du:
                tracks.append(dict(x=d["x"], y=d["y"], vx=0.0, vy=0.0, first=fi, last=fi, life=1, hist=[[fi, d["x"], d["y"]]],
                                   cols=[d["col"]], col=list(d["col"]), exited=bool(d.get("edge"))))
    real = [t for t in tracks if t["life"] >= min_life]
    if len(real) < 2:
        raise ValueError("Players were seen but could not be followed. Try a steadier part of the video, or a shorter length.")
    for t in real:
        t["med"] = np.median(np.asarray(t["cols"], float), axis=0)
    meds = np.asarray([t["med"] for t in real])
    life = np.asarray([t["life"] for t in real], float)
    k = 3 if len(real) >= 5 else 2
    lab, cs = _kmeans_w(meds, life, k)
    weight = np.array([life[lab == i].sum() for i in range(k)])
    main = list(np.argsort(-weight)[:2])
    team_of = {}
    for i in range(k):
        if i in main:
            team_of[i] = (main.index(i), "player")
        else:                                           # small third cluster: same kit as a team (lighting) or a different person type
            d = [float(np.linalg.norm(cs[i] - cs[m])) for m in main]
            j = int(np.argmin(d))
            team_of[i] = (j, "player") if d[j] < 90 else (j, "other")
    for t, l in zip(real, lab):
        t["team"], t["kind"] = team_of[int(l)]

    def size_of(k):
        return sum(t["life"] for t in real if t["team"] == k and t["kind"] == "player")
    if size_of(0) < size_of(1):
        for t in real:
            t["team"] = 1 - t["team"]

    def mean_x(k):
        xs = [np.mean([h[1] for h in t["hist"]]) for t in real if t["team"] == k and t["kind"] == "player"]
        return float(np.mean(xs)) if xs else PITCH_W / 2

    keepers = referees = 0
    for t in real:
        if t["kind"] != "other":
            continue
        mx = float(np.mean([h[1] for h in t["hist"]]))
        my = float(np.mean([h[2] for h in t["hist"]]))
        if t["life"] >= 6 and (mx < 20 or mx > 85) and 14 < my < 54:
            t["kind"] = "keeper"
            t["team"] = 0 if (mx < PITCH_W / 2) == (mean_x(0) < mean_x(1)) else 1
            keepers += 1
        else:
            t["kind"] = "referee"
            referees += 1
    keep = [t for t in real if t["kind"] in ("player", "keeper")]
    out = [{"t": round(float(f["t"]), 3), "players": []} for f in frames]
    coast = round(coast_sec * fps)
    for t in keep:
        h = [list(a) for a in t["hist"]]
        for i in range(1, len(h) - 1):
            if t["hist"][i + 1][0] - t["hist"][i - 1][0] == 2:
                h[i][1] = 0.25 * t["hist"][i - 1][1] + 0.5 * t["hist"][i][1] + 0.25 * t["hist"][i + 1][1]
                h[i][2] = 0.25 * t["hist"][i - 1][2] + 0.5 * t["hist"][i][2] + 0.25 * t["hist"][i + 1][2]
        x, y, f0 = h[-1][1], h[-1][2], h[-1][0]
        if not t["exited"]:
            for c in range(1, coast + 1):
                if f0 + c >= len(frames):
                    break
                x += t["vx"] * 0.8 ** c
                y += t["vy"] * 0.8 ** c
                h.append([f0 + c, x, y])
        t["out"], t["end"] = h, h[-1][0]
    used = [0, 0]
    dropped = [0, 0]
    r2 = lambda v: round(float(v), 2)
    for team in (0, 1):
        free = [-10**9] * 11
        for t in sorted((q for q in keep if q["team"] == team), key=lambda q: q["first"]):
            slot = next((i for i, end in enumerate(free) if end + 3 < t["first"]), None)   # >= 3 frames apart: never glide between two people
            if slot is None:
                dropped[team] += 1
                continue
            free[slot] = t["end"]
            used[team] += 1
            pid, h = team * 11 + slot + 1, t["out"]
            for i in range(len(h)):
                out[h[i][0]]["players"].append({"id": pid, "team": team, "x": r2(h[i][1]), "y": r2(h[i][2])})
                if i + 1 < len(h):
                    for g in range(h[i][0] + 1, h[i + 1][0]):
                        u = (g - h[i][0]) / (h[i + 1][0] - h[i][0])
                        out[g]["players"].append({"id": pid, "team": team, "x": r2(h[i][1] + (h[i + 1][1] - h[i][1]) * u),
                                                  "y": r2(h[i][2] + (h[i + 1][2] - h[i][2]) * u)})
    # ball
    bs = [(i, f["ball"]["x"], f["ball"]["y"]) for i, f in enumerate(frames) if f.get("ball")]
    ok_ball = {a[0] for a in bs if any(b is not a and abs(b[0] - a[0]) <= 3 and np.hypot(a[1] - b[1], a[2] - b[2]) <= 40 * abs(b[0] - a[0]) / fps + 3 for b in bs)}
    ball_n, last = 0, -1
    for i, f in enumerate(frames):
        if f.get("ball") and i in ok_ball:
            out[i]["ball"] = {"x": r2(f["ball"]["x"]), "y": r2(f["ball"]["y"])}
            ball_n += 1
            if last >= 0 and 1 < i - last <= 4:
                a, b = out[last]["ball"], out[i]["ball"]
                for g in range(last + 1, i):
                    u = (g - last) / (i - last)
                    out[g]["ball"] = {"x": r2(a["x"] + (b["x"] - a["x"]) * u), "y": r2(a["y"] + (b["y"] - a["y"]) * u)}
            last = i
    clean = [f for f in out if f["players"] or f.get("ball")]
    team_col = []
    for k in (0, 1):
        ts = [t["med"] for t in keep if t["team"] == k and t["kind"] == "player"]
        team_col.append(to_hex(np.median(ts, axis=0)) if ts else None)
    refs = [t["med"] for t in real if t["kind"] == "referee"]
    counts = [[sum(1 for p in f["players"] if p["team"] == k) for f in clean] for k in (0, 1)]
    return {"fps": float(fps), "source": "YOLO video tracker", "frames": clean, "kits": team_col,
            "refereeKit": to_hex(np.median(refs, axis=0)) if refs else None,
            "stats": {"detections": n_det, "frames": len(frames), "tracks": used, "dropped": dropped, "keepers": keepers,
                      "referees": referees, "ballFrames": ball_n, "maxOnScreen": [max(c, default=0) for c in counts],
                      "avgOnScreen": [round(float(np.mean(c)), 1) if c else 0 for c in counts]}}
