# Tracking guide: from video to the board

Two ways to turn a match video into player positions. Both end in the same `tracking.json`, so the board, replay, plan comparison and stats work the same on either.

| | A. In the browser (`web/videotrack.js`) | B. Python pipeline (`tactics/pipeline.py`) |
|---|---|---|
| Setup | None. Open `index.html`, load an MP4 | Python, OpenCV, ultralytics (YOLO) |
| Finds players by | Anything that is not grass in the pitch area (shirt, skin, hair, boots, shorts), size and shape checks; green kits via skin/hair/boots | YOLO neural network (learned person shape) |
| Camera | Fixed, or moving (follows pan, tilt and slow zoom; stops at a camera cut) | Fixed only (one calibration) |
| Ball | Best effort: small white round blob on grass | Not tracked |
| Best for | Quick look, game footage, demos | Real fixed-camera match video, the evaluation chapter |
| Status | Experimental. Tested on a synthetic clip only | Written. **Not yet validated on real footage** |

Neither method is exact. Positions come from pixels, so they carry error from the camera angle, calibration clicks, players overlapping and missed detections. The only way to know how big the error is: annotate frames by hand and run `tactics.evaluate` (section 4). Report those numbers, not claims.

---

## 1. Method A: tracking in the browser

1. Open `web/index.html` in Chrome or Edge.
2. Open the **Replay** tab and press **Load tracking / video**. Choose an MP4 (or WebM/MOV). The tracker window opens with three numbered steps.
3. **Step 1, about the video.** Camera: *Moves / pans / zooms* for TV, *Fixed* for a tripod or high camera. Start and Length: which seconds to track (10 to 20 s is plenty). Changing Start shows that frame. *Ignore top %* hides the scoreboard.
4. **Step 2, mark four spots.** Tap what you can see in the frame: centre circle, halfway line + circle, left or right penalty box, or pitch corners. The little pitch diagram shows the four spots and which one is next. Click them on the video in that order. The magnifier (top right of the video) helps you click exactly. You can drag any dot afterwards to nudge it.
5. **Step 3, check.** Blue pitch lines are drawn on the video from your four clicks. If they sit on the white lines, press **Start tracking**. If they drift away, drag the dots until they fit, or Clear all and start again.
6. When it finishes:
   - the board's two kit colours are set from the video;
   - the replay plays beside the video, with "In view: N home, N away" on the pitch;
   - use **Swap teams** if the teams are the wrong way round and **Flip sides** if the pitch is mirrored.

**Tips for better results**
- Higher resolution video helps a lot: players are only a few pixels wide in small clips.
- Pick a stretch where the camera is steady and few players overlap.
- With a moving camera, calibrate on a frame where your four points are clearly visible. The tracker then follows the pan by matching background texture between frames.
- Short clips drift less than long ones (pan errors add up).

**What it does for you**
- **Camera:** it matches background texture between frames to follow pan, tilt and zoom, so positions stay on the pitch while the camera moves. If the camera cuts to a new angle (or whips too fast) it stops and tells you the time; run again from there and mark the pitch again.
- **Keeping players steady:** every detection is followed by position and colour, short misses are filled in, and a player is only dropped after about half a second out of sight, so players should not flicker. Players leaving the frame do disappear.
- **Teams, keepers, referees:** shirt colours of whole tracks are split into two teams. A track that fits neither team is a goalkeeper if it stays near a goal line (given to the team defending that goal) and a referee otherwise (left out).
- **Green kits:** a green shirt looks like grass, so the tracker also uses the head (skin, hair), shorts and boots, and joins the head to the legs above and below the shirt. Far-away green-kit players are the hardest case.
- **Close-ups:** feet cut off by the bottom of the frame or people cut by the side are skipped, because their position on the pitch would be wrong.

**Known limits**
- Only players inside the camera view appear, so a close-up never shows 22 players.
- Camera cuts and replays stop the run. Track one continuous shot at a time.
- Players standing in a group can merge into one detection; wide blobs are split, but not perfectly.
- Two kits that are very similar in colour, or a referee dressed like a team, can be mixed up.
- The ball is small and often hidden or on a player's feet; expect gaps.
- Drift builds up over long clips; keep runs short.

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
