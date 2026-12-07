"""Make a synthetic broadcast-style clip for testing the in-browser video tracker.

22 coloured players and a ball move on a striped pitch seen in perspective; the camera PANS
(optional) and a static scoreboard sits on top, like real TV footage. Ground truth is saved.

Modes: pan, fixed, zoom (pan + zoom in), green (one team wears grass-green kit). A referee (yellow) is always present.
Usage: python make_synthetic_clip.py OUTDIR [pan|fixed|zoom|green]  -> OUTDIR/syn.mp4, OUTDIR/gt.json
gt.json: fps, gt (per frame: 22 [x,y] metres), ball (per frame [x,y]), clicks (4 centre-circle
points in frame 0 pixels, in the order top, right, bottom, left), pan (camera x offsets).
"""
import json
import os
import subprocess
import sys

import cv2
import numpy as np

OUT = sys.argv[1] if len(sys.argv) > 1 else "."
MODE = sys.argv[2] if len(sys.argv) > 2 else "pan"
os.makedirs(OUT, exist_ok=True)
W, H, FPS, DUR = 1280, 720, 12, 14
WW = 2800
corners = np.float32([[500, 150], [2300, 150], [2700, 690], [100, 690]])
M = cv2.getPerspectiveTransform(np.float32([[0, 0], [105, 0], [105, 68], [0, 68]]), corners)
pt = lambda x, y: cv2.perspectiveTransform(np.float32([[[x, y]]]), M)[0, 0]

world = np.full((H, WW, 3), (35, 90, 40), np.uint8)
for i in range(21):                                    # mowing stripes: alternate shades every 5 m
    poly = np.int32([pt(i * 5, 0), pt(i * 5 + 5, 0), pt(i * 5 + 5, 68), pt(i * 5, 68)])
    cv2.fillConvexPoly(world, poly, (45, 130, 55) if i % 2 else (40, 115, 50))
def line(a, b): cv2.line(world, tuple(map(int, pt(*a))), tuple(map(int, pt(*b))), (235, 235, 235), 3)
for a, b in [((0, 0), (105, 0)), ((105, 0), (105, 68)), ((105, 68), (0, 68)), ((0, 68), (0, 0)), ((52.5, 0), (52.5, 68))]: line(a, b)
th = np.linspace(0, 2 * np.pi, 80); circ = [pt(52.5 + 9.15 * np.cos(t), 34 + 9.15 * np.sin(t)) for t in th]
cv2.polylines(world, [np.int32(circ)], True, (235, 235, 235), 3)
for x0, x1 in ((0, 16.5), (88.5, 105)):
    for a, b in [((x0, 13.84), (x1, 13.84)), ((x0, 54.16), (x1, 54.16)), ((16.5 if x0 == 0 else 88.5, 13.84), (16.5 if x0 == 0 else 88.5, 54.16))]: line(a, b)

rng = np.random.default_rng(5)
P = rng.uniform([30, 10], [75, 58], (22, 2)); V = rng.uniform(-2.5, 2.5, (22, 2)); B = np.array([52.0, 34.0]); BV = np.array([6.0, 2.0])
pan = [int(400 + 600 * i / (FPS * DUR)) if MODE in ("pan", "green", "zoom") else 640 for i in range(FPS * DUR)]
REF = np.array([50.0, 20.0]); RV = np.array([2.0, 1.5])
gt, ball, refs = [], [], []
raw = cv2.VideoWriter(os.path.join(OUT, "raw.avi"), cv2.VideoWriter_fourcc(*"MJPG"), FPS, (W, H))
for i in range(FPS * DUR):
    f = world.copy()
    P += V / FPS; B += BV / FPS; REF += RV / FPS
    for a, lim in ((0, (25, 80)), (1, (6, 62))):
        if REF[a] < lim[0] or REF[a] > lim[1]: RV[a] *= -1
    for k in range(22):
        for a, lim in ((0, (25, 80)), (1, (6, 62))):
            if P[k, a] < lim[0] or P[k, a] > lim[1]: V[k, a] *= -1
    for a, lim in ((0, (25, 80)), (1, (6, 62))):
        if B[a] < lim[0] or B[a] > lim[1]: BV[a] *= -1
    people = [(P[k, 1], k, P[k]) for k in range(22)] + [(REF[1], 22, REF)]
    for _, k, xy in sorted(people, key=lambda q: q[0]):   # far people first
        x, y = xy; foot = pt(x, y); sc = abs(pt(x + 1, y)[0] - foot[0])
        h = int(sc * 1.8); w = int(sc * 0.55); fx, fy = int(foot[0]), int(foot[1])
        shirt = (40, 40, 215) if k < 11 else (215, 70, 40)
        if MODE == "green" and k >= 11: shirt = (45, 150, 60)
        if k == 22: shirt = (30, 225, 235)
        cv2.rectangle(f, (fx - w // 2, fy - h), (fx + w // 2, fy - int(h * .45)), shirt, -1)
        cv2.rectangle(f, (fx - w // 2, fy - int(h * .45)), (fx + w // 2, fy - int(h * .15)), (25, 25, 25), -1)
        cv2.rectangle(f, (fx - w // 2 + 1, fy - int(h * .15)), (fx + w // 2 - 1, fy), (190, 150, 120), -1)
        cv2.circle(f, (fx, fy - h - int(h * .08)), max(2, int(h * .09)), (170, 140, 110), -1)
        cv2.rectangle(f, (fx - max(1, int(h * .07)), fy - h - int(h * .19)), (fx + max(1, int(h * .07)), fy - h - int(h * .12)), (20, 20, 25), -1)    # hair
        cv2.rectangle(f, (fx - w // 2 - 1, fy - int(h * .05)), (fx + w // 2 + 1, fy), (15, 15, 15), -1)   # boots
    bp = pt(*B); br = max(2, int(abs(pt(B[0] + .22, B[1])[0] - bp[0]) * 1.2))
    cv2.circle(f, (int(bp[0]), int(bp[1]) - br), br, (250, 250, 250), -1)
    if MODE == "zoom":                                  # zoom in 1.0 -> 1.5 over the clip, keeping the centre fixed
        zs = 1 + 0.5 * i / (FPS * DUR); cw, ch = int(W / zs), int(H / zs); x0 = pan[i] + (W - cw) // 2; y0 = (H - ch) // 2
        frame = cv2.resize(f[y0:y0 + ch, x0:x0 + cw], (W, H), interpolation=cv2.INTER_LINEAR)
    else:
        frame = f[:, pan[i]:pan[i] + W].copy()
    cv2.rectangle(frame, (440, 8), (840, 56), (20, 20, 120), -1); cv2.putText(frame, "HOME 0-0 AWAY", (470, 42), cv2.FONT_HERSHEY_SIMPLEX, 1, (255, 255, 255), 2)
    raw.write(frame); gt.append(P.tolist()); refs.append(REF.tolist()); ball.append(B.tolist())
raw.release()
c = [pt(52.5, 34 - 9.15), pt(52.5 + 9.15, 34), pt(52.5, 34 + 9.15), pt(52.5 - 9.15, 34)]
json.dump({"fps": FPS, "gt": gt, "ref": refs, "ball": ball, "pan": pan, "clicks": [[float(p[0] - pan[0]), float(p[1])] for p in c]}, open(os.path.join(OUT, "gt.json"), "w"))
subprocess.run(f"ffmpeg -y -loglevel error -i {OUT}/raw.avi -c:v libx264 -pix_fmt yuv420p {OUT}/syn.mp4", shell=True, check=True)
