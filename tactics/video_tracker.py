"""Track players and the ball from a match video with YOLO, following the camera as it pans and zooms.

    python -m tactics.video_tracker clip.mp4 --features circle --camera pan --start 12 --length 15 --out tracking.json

Steps (see docs/TRACKING_GUIDE.md):
  1. Calibrate: you click four known pitch spots in the frame at --start. They give a homography (pixels -> pitch metres).
  2. For each sampled frame YOLO finds people (and the ball). The foot point of each person box is mapped to the pitch.
  3. The camera: pitch-plane features are followed from frame to frame (optical flow + RANSAC homography), so the
     calibration keeps working while the camera pans, tilts and zooms. A camera cut stops the run and is reported.
  4. tactics.tracker follows people by position and colour, finds the two teams and the kit colours, gives keepers to
     the right team, leaves referees out, fills short misses and smooths.

Needs: pip install -r requirements.txt   (opencv-python, ultralytics). The first run downloads the YOLO weights.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Callable

import cv2
import numpy as np

from tactics.geometry import FEATURES, PITCH_H, PITCH_W, apply_homography, feature_points, homography_dlt
from tactics.tracker import build_tracking, kit_colour

PRESETS = {
    "circle": ["Centre circle: top", "Centre circle: right", "Centre circle: bottom", "Centre circle: left"],
    "halfway": ["Halfway line: top end", "Centre circle: right", "Halfway line: bottom end", "Centre circle: left"],
    "leftbox": ["Left box: goal line top", "Left box: front top", "Left box: front bottom", "Left box: goal line bottom"],
    "rightbox": ["Right box: goal line top", "Right box: front top", "Right box: front bottom", "Right box: goal line bottom"],
    "corners": ["Corner: top-left", "Corner: top-right", "Corner: bottom-right", "Corner: bottom-left"],
}


def grass_mask(bgr: np.ndarray) -> np.ndarray:
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    return cv2.inRange(hsv, (30, 40, 30), (90, 255, 255))


def camera_step(prev_gray, gray, prev_bgr, boxes, ignore_top: float):
    """Homography taking points of the previous frame to this frame, from pitch-plane features. None if it cannot be found."""
    h, w = gray.shape
    m = cv2.morphologyEx(grass_mask(prev_bgr), cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))   # grass + the lines on it
    m[: int(h * ignore_top)] = 0
    for x1, y1, x2, y2 in boxes:                                                              # people move on their own
        m[max(0, int(y1) - 4): int(y2) + 4, max(0, int(x1) - 4): int(x2) + 4] = 0
    pts = cv2.goodFeaturesToTrack(prev_gray, 500, 0.008, 8, mask=m)
    if pts is None or len(pts) < 25:
        return None, 0.0
    nxt, st, _ = cv2.calcOpticalFlowPyrLK(prev_gray, gray, pts, None, winSize=(25, 25), maxLevel=4)
    ok = st.ravel() == 1
    if ok.sum() < 25:
        return None, 0.0
    g, inl = cv2.findHomography(pts[ok], nxt[ok], cv2.RANSAC, 2.5)
    if g is None:
        return None, 0.0
    ratio = float(inl.sum()) / float(ok.sum())
    return (g, ratio) if inl.sum() >= 20 else (None, ratio)


def torso_crop(bgr, box):
    x1, y1, x2, y2 = (int(v) for v in box)
    bh, bw = y2 - y1, x2 - x1
    ya, yb, xa, xb = y1 + int(0.2 * bh), y1 + int(0.55 * bh), x1 + int(0.25 * bw), x2 - int(0.25 * bw)
    return bgr[max(0, ya):max(1, yb), max(0, xa):max(1, xb)]


def local_grass(bgr, box):
    """Median colour of grass pixels next to the box (left and right), RGB."""
    x1, y1, x2, y2 = (int(v) for v in box)
    bh, bw = y2 - y1, x2 - x1
    h, w = bgr.shape[:2]
    ya, yb = max(0, y1 + int(0.6 * bh)), min(h, y2)
    parts = []
    for xa, xb in ((x1 - bw, x1 - 2), (x2 + 2, x2 + bw)):
        xa, xb = max(0, xa), min(w, xb)
        if xb - xa > 2 and yb - ya > 2:
            c = bgr[ya:yb, xa:xb]
            g = grass_mask(c) > 0
            if g.mean() > 0.4:
                parts.append(c[g])
    if not parts:
        return None
    return np.median(np.concatenate(parts), axis=0)[::-1]            # BGR -> RGB


def track_video(path: str, clicks, features, camera: str = "pan", start: float = 0.0, length: float = 15.0, fps: float = 10.0,
                model: str = "yolov8m.pt", conf: float = 0.2, imgsz: int | None = None, ignore_top: float = 0.12,
                progress: Callable[[float, str], None] | None = None, cancel: Callable[[], bool] | None = None,
                frames_out: list | None = None) -> dict:
    """Run the whole pipeline. clicks: four (x, y) pixel points in the video frame at `start`; features: four names from FEATURES."""
    from ultralytics import YOLO

    progress = progress or (lambda p, m: None)
    cancel = cancel or (lambda: False)
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise ValueError("Could not open the video.")
    vfps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    total = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
    dur = min(length, max(0.5, total / vfps - start)) if total else length
    n = max(2, int(dur * fps))
    h0 = homography_dlt(np.asarray(clicks, float), feature_points(features))
    yolo = YOLO(model)
    frames, prev, prev_boxes = [], None, []
    cum = np.eye(3)
    cut_at = None
    for i in range(n):
        if cancel():
            raise RuntimeError("Cancelled")
        t = start + i / fps
        cap.set(cv2.CAP_PROP_POS_MSEC, t * 1000)
        ok, bgr = cap.read()
        if not ok:
            break
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        if prev is not None and camera == "pan":
            g, ratio = camera_step(prev[0], gray, prev[1], prev_boxes, ignore_top)
            if g is None or ratio < 0.3:
                cut_at = round(t, 1)
                break
            sc = np.sqrt(abs(np.linalg.det(g[:2, :2])))
            if not 0.7 < sc < 1.4:
                cut_at = round(t, 1)
                break
            cum = cum @ np.linalg.inv(g)                        # this frame -> first frame
        h, w = bgr.shape[:2]
        size = imgsz or int(min(1920, max(1280, round(w / 32) * 32)))
        scale = 1.0
        src = bgr
        if w < 1280:                                            # small frames: upscale so small players have enough pixels
            scale = 1280 / w
            src = cv2.resize(bgr, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
        res = yolo.predict(src, imgsz=size, conf=min(conf, 0.12), classes=[0, 32], verbose=False)[0]
        boxes_all = (res.boxes.xyxy.cpu().numpy() / scale) if len(res.boxes) else np.zeros((0, 4))
        clss = res.boxes.cls.cpu().numpy() if len(res.boxes) else np.zeros(0)
        confs = res.boxes.conf.cpu().numpy() if len(res.boxes) else np.zeros(0)
        hm = h0 @ cum
        dets, ball, ball_conf = [], None, 0.0
        person_boxes = []
        for b, c, cf in zip(boxes_all, clss, confs):
            x1, y1, x2, y2 = b
            if c == 32:
                if cf > ball_conf:
                    px, py = apply_homography(hm, [[(x1 + x2) / 2, y2]])[0]
                    if -3 <= px <= PITCH_W + 3 and -3 <= py <= PITCH_H + 3:
                        ball, ball_conf = {"x": float(px), "y": float(py)}, float(cf)
                continue
            if cf < conf or y2 >= h - 2 or y2 < h * ignore_top or (y2 - y1) < 8:
                continue                                        # low confidence, feet cut off, scoreboard area, tiny
            person_boxes.append(b)
            px, py = apply_homography(hm, [[(x1 + x2) / 2, y2]])[0]
            if not (-3 <= px <= PITCH_W + 3 and -3 <= py <= PITCH_H + 3):
                continue                                        # staff, crowd, bench
            crop = torso_crop(bgr, b)
            col = kit_colour(crop[:, :, ::-1], local_grass(bgr, b)) if crop.size else None
            if col is None:
                continue
            edge = x1 < w * 0.03 or x2 > w * 0.97 or y1 < h * 0.03
            dets.append({"x": float(px), "y": float(py), "col": col, "edge": bool(edge)})
        frames.append({"t": i / fps, "dets": dets, "ball": ball})
        prev, prev_boxes = (gray, bgr), person_boxes
        progress((i + 1) / n * 0.95, f"Frame {i + 1} of {n}")
    cap.release()
    progress(0.97, "Building tracks")
    if frames_out is not None:
        frames_out.extend(frames)                               # raw per-frame detections (for tuning tactics.tracker without rerunning YOLO)
    res = build_tracking(frames, fps)
    res["stats"]["cutAt"] = cut_at
    return res


def _pick_points(frame, names):
    pts: list[list[int]] = []
    img = frame.copy()

    def on_click(event, x, y, *_):
        if event == cv2.EVENT_LBUTTONDOWN and len(pts) < 4:
            pts.append([x, y])
            cv2.circle(img, (x, y), 7, (0, 255, 255), -1)
            cv2.putText(img, str(len(pts)), (x + 9, y - 9), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (0, 255, 255), 2)
            cv2.imshow("Calibrate", img)

    print("Click these four spots in order:")
    for i, nme in enumerate(names, 1):
        print(f"  {i}. {nme}")
    cv2.imshow("Calibrate", img)
    cv2.setMouseCallback("Calibrate", on_click)
    while len(pts) < 4:
        cv2.waitKey(50)
    cv2.waitKey(400)
    cv2.destroyAllWindows()
    return pts


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("video")
    ap.add_argument("--features", choices=sorted(PRESETS), default="circle", help="which four pitch spots you will click")
    ap.add_argument("--camera", choices=["pan", "fixed"], default="pan")
    ap.add_argument("--start", type=float, default=0.0)
    ap.add_argument("--length", type=float, default=15.0)
    ap.add_argument("--fps", type=float, default=10.0, help="samples per second (10 is smooth)")
    ap.add_argument("--model", default="yolov8m.pt", help="yolov8n.pt is fastest, yolov8m.pt finds more small players")
    ap.add_argument("--out", default="tracking.json")
    a = ap.parse_args()
    cap = cv2.VideoCapture(a.video)
    cap.set(cv2.CAP_PROP_POS_MSEC, a.start * 1000)
    ok, frame = cap.read()
    cap.release()
    if not ok:
        raise SystemExit("Could not read the video at that start time.")
    names = PRESETS[a.features]
    pts = _pick_points(frame, names)
    data = track_video(a.video, pts, names, a.camera, a.start, a.length, a.fps, a.model, progress=lambda p, m: print(f"\r{m:<30}", end=""))
    Path(a.out).write_text(json.dumps(data), encoding="utf8")
    s = data["stats"]
    print(f"\nWrote {a.out}: up to {s['maxOnScreen'][0]} + {s['maxOnScreen'][1]} players in view, {s['referees']} referee track(s) left out, "
          f"ball in {s['ballFrames']} frames." + (f" Stopped at a camera cut near {s['cutAt']} s." if s["cutAt"] is not None else ""))


if __name__ == "__main__":
    main()
