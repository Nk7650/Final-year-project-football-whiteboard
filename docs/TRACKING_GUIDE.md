# Tracking guide: from video to the board

Two ways to turn a match video into player positions. Both end in the same `tracking.json`, so the board, replay, plan comparison and stats work the same on either.

| | A. In the browser (`web/videotrack.js`) | B. Python pipeline (`tactics/pipeline.py`) |
|---|---|---|
| Setup | None. Open `index.html`, load an MP4 | Python, OpenCV, ultralytics (YOLO) |
| Finds players by | Shirt colour against grass, size and shape checks | YOLO neural network (learned person shape) |
| Camera | Fixed **or** panning (follows pans, not zoom) | Fixed only (one calibration) |
| Ball | Best effort: small white round blob on grass | Not tracked |
| Best for | Quick look, game footage, demos | Real fixed-camera match video, the evaluation chapter |
| Status | Experimental. Tested on a synthetic clip only | Written. **Not yet validated on real footage** |

Neither method is exact. Positions come from pixels, so they carry error from the camera angle, calibration clicks, players overlapping and missed detections. The only way to know how big the error is: annotate frames by hand and run `tactics.evaluate` (section 4). Report those numbers, not claims.

---

## 1. Method A: tracking in the browser

1. Open `web/index.html` in Chrome or Edge.
2. Click **Load tracking / video** (Replay tab or the top bar) and choose an MP4 (or WebM/MOV).
3. The tracker dialog opens on the first frame. Set:
   - **Camera**: *Moves / pans* for TV broadcast, *Fixed* for a tripod or high camera.
   - **Start / Length**: which seconds to track. Start with 10 to 20 s. Changing Start shows that frame.
   - **Ignore top %**: hides the scoreboard strip so it is not mistaken for players.
4. **Calibrate**: choose which four pitch features you can see, then click them on the video in order.
   - *Pick pitch features I can see* lets you choose from the centre circle (top/right/bottom/left), halfway line ends, penalty box and 6-yard box corners, penalty spots and pitch corners. Choose four that are spread out, not in a straight line.
   - Click as precisely as you can. A 5 px mistake at the far side of the pitch can be metres of error.
5. Press **Start tracking**. Progress shows; the replay opens when done.
6. Check it: play the replay beside the video. If the teams are the wrong way round use **Swap teams**; if the pitch is mirrored use **Flip sides**.

**Tips for better results**
- Higher resolution video helps a lot: players are only a few pixels wide in small clips.
- Pick a stretch where the camera is steady and few players overlap.
- With a moving camera, calibrate on a frame where your four points are clearly visible. The tracker then follows the pan by matching background texture between frames.
- Short clips drift less than long ones (pan errors add up).

**Known limits**
- Only players inside the camera view appear, so a close-up will never show 22 players.
- Zoom is not followed (only left/right/up/down movement). Heavy zooms or cuts to another camera break the mapping. Track one continuous shot at a time.
- Players standing in a group can merge into one detection; the tracker splits wide blobs, but not perfectly.
- Goalkeepers and referees can be put in the wrong team because teams are split by colour into two groups.
- Green kit blends with the grass and is missed.
- The ball is small and often hidden or on a player's feet; expect gaps.

---

## 2. Method B: the Python pipeline (understanding it)

Run:

```powershell
pip install -r requirements.txt
python -m tactics.pipeline clip.mp4 --box left --every 5 --out tracking.json
python -m tactics.export tracking.json
```

`--box left|right` says which penalty area you will click for calibration. `--every 5` processes every 5th frame (about 5 per second for 25 fps video). `--model` picks the YOLO weights (default `yolov8n.pt`, small and fast; a bigger model such as `yolov8m.pt` finds more small players).

What happens, in order:

1. **Calibrate** (`calibrate()` in `pipeline.py`). The first frame opens. You click the four corners of one penalty area. `landmarks()` in `geometry.py` knows those corners in metres on a 105 x 68 pitch.
2. **Homography** (`homography_dlt`). Four pixel/metre pairs give a 3x3 matrix that converts any pixel on the grass into pitch metres. This is the key step: it turns "where in the picture" into "where on the pitch".
3. **Detect + track** (YOLO with ByteTrack). For each processed frame YOLO draws a box around each person and ByteTrack gives each person a track id that persists across frames.
4. **Foot point**. The bottom-centre of each box is the player's feet on the ground, so that is the point converted with the homography (not the box centre, which floats above the pitch).
5. **Filter** (`on_pitch`). Points outside the pitch (crowd, bench, staff) are discarded.
6. **Shirt colour** (`shirt_colour`). A patch of the upper body is sampled for each detection.
7. **Teams** (`cluster_teams` in `trackdata.py`). The median colour per track is split into two groups with 2-means. The lowest track id is always team 0, so reruns give the same colours.
8. **Save** (`build_tracking`, `save_tracking`). Writes `{fps, frames:[{t, players:[{id, team, x, y}]}]}`, the format the board reads.

Limits: one fixed calibration, so the camera must not move or zoom; the ball is not tracked; ids can switch when players cross.

---

## 3. Which should I use?

- **Fixed camera, real match, for the report:** B, then evaluate it (section 4).
- **TV/game footage with a panning camera, or a quick demo:** A.
- Unsure: run both on the same 20 s clip and compare in the replay. Any difference is itself a finding.

---

## 4. Measuring accuracy (what the report needs)

1. Pick 20 to 30 frames across the clip, including crowded and open moments.
2. For each, click every visible player's feet in the video, convert to metres with the same calibration, and save as `ground_truth.json`.
3. Run `python -m tactics.evaluate tracking.json ground_truth.json --gate 2.0 --json results.json` (and `--gate 1.0`, `--gate 3.0`).
4. Record precision, recall, F1 and position error in `docs/EVALUATION.md`.

On the **synthetic test clip** (`tests/make_synthetic_clip.py`, clean colours, no occlusion) the browser tracker's median position error was well under 1 m. That only shows the code works end to end. It says nothing about real footage, which is harder.
