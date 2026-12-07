# Tracking guide: from video to the board

Two ways to turn a match video into player positions. Both end in the same `tracking.json`, so the board, replay, plan comparison and stats work the same on either.

| | A. In the browser (`web/videotrack.js`) | B. Python pipeline (`tactics/pipeline.py`) |
|---|---|---|
| Setup | None. Open `index.html`, load an MP4 | `pip install -r requirements.txt`, then `python -m tactics.serve` |
| Finds players by | Anything that is not grass in the pitch area (shirt, skin, hair, boots, shorts), size and shape checks; green kits via skin/hair/boots | YOLO neural network (learned person shape), also the ball |
| Camera | Fixed, or moving (follows pan, tilt and slow zoom; stops at a camera cut) | Same: fixed or moving, stops at a camera cut |
| Ball | Best effort: small white round blob on grass | Not tracked |
| Best for | A quick look, demos, when you cannot install anything | Real match video and the evaluation chapter (more accurate on small players) |
| Status | Experimental. Tested on made-up clips only | Checked on a real frame with simulated camera motion. **Accuracy not yet measured** |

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

## 2. Method B: YOLO (accurate), and how the pipeline works

YOLO is a neural network trained on millions of photos to draw a box round every person. It finds players the colour method cannot, including small and far-away ones, whatever their kit colour. Method B uses it, and it follows a panning, zooming camera.

**Two ways to run it**

1. **From the web page (easiest).** Install once, then start the helper and use the board as normal:

```powershell
pip install -r requirements.txt
python -m tactics.serve          # leave this window open, then open http://127.0.0.1:8765/
```

   Load your MP4. The tracker window says "YOLO helper found" and offers **Accurate (YOLO helper)**. The video goes only to this program on your own computer. Pick the three steps as in section 1 and press Start tracking. Progress is shown. The first run downloads the YOLO weights (about 50 MB for the default model).

2. **From the command line:**

```powershell
python -m tactics.video_tracker clip.mp4 --features circle --camera pan --start 12 --length 15 --out tracking.json
```

   A window opens at `--start`; click the four spots it lists, in order. Then load `tracking.json` in the board with *Load tracking / video*.

Options: `--features circle|halfway|leftbox|rightbox|corners` (which four spots you will click), `--camera pan|fixed`, `--model yolov8n.pt` (fastest) / `yolov8s.pt` / `yolov8m.pt` (finds the most small players, default), `--fps 10`. On a laptop CPU expect roughly 2 seconds per sampled frame with the default model (a 15 second clip at 10 per second is a few minutes); a graphics card is much faster. Use `yolov8n.pt` for a quick look.

**What happens, in order** (code in `tactics/video_tracker.py` and `tactics/tracker.py`)

1. **Calibrate.** You click four known pitch spots in the first frame. `geometry.FEATURES` knows where each is in metres on a 105 x 68 pitch. `homography_dlt` turns the four pairs into a 3x3 matrix that converts any pixel on the grass into pitch metres. This step is what turns "where in the picture" into "where on the pitch".
2. **Detect.** Each sampled frame goes through YOLO (small frames are enlarged first so small players have enough pixels). It returns person boxes and ball boxes with a confidence.
3. **Foot point.** The bottom-centre of each person box is where the feet touch the ground, so that point (not the box centre) is converted to metres. People outside the pitch (crowd, staff, bench) are dropped, as are boxes whose feet are cut off by the bottom of the frame.
4. **Follow the camera.** Corner features on the grass and lines (not on people) are tracked from one frame to the next with optical flow; a robust fit (RANSAC) gives the camera's movement as a homography. Chaining those matrices keeps the first calibration valid while the camera pans, tilts and zooms. If the features cannot be matched (a camera cut) the run stops and tells you the time.
5. **Kit colour.** From the torso of each box: pixels like the surrounding grass, skin and very dark pixels are removed, and the saturated middle of what remains is the kit colour.
6. **Follow people** (`tactics.tracker`). Each detection is joined to a track by position (with a speed limit and a short prediction) AND colour, so identities hold. Short misses are filled in, tracks are lightly smoothed, and a player is dropped only about half a second after they were last seen (not at all if they walked out of the frame).
7. **Teams, keepers, referees.** Track colours are grouped into three. The two biggest groups are the teams. A small group far from both is the referee (left out) or a goalkeeper (kept, given to the team defending the nearest goal).
8. **Save.** Writes `{fps, frames:[{t, players:[{id, team, x, y}], ball}], kits}`. The board reads it, sets the kit colours, and shows how many are in view.

**What was checked.** On a real frame from a game broadcast (your screenshot) YOLO found about 20 people, the colour method far fewer. I then made a clip that pans and zooms (25 %) across that frame and ran the whole pipeline: the people who stand still stayed within a few centimetres of the same pitch position for almost all tracks, the referee was separated from the teams, and the two kit colours were found. That checks the camera following and the detection. It is **not** a measured accuracy: that needs hand-marked frames from real footage (section 4).

---

## 3. Which should I use?

- **Anything real, and for the report:** B (YOLO), then evaluate it (section 4).
- **A quick look, or no install possible:** A.
- Unsure: run both on the same 20 s clip and compare in the replay. Any difference is itself a finding.

---

## 4. Measuring accuracy (what the report needs)

1. Pick 20 to 30 frames across the clip, including crowded and open moments.
2. For each, click every visible player's feet in the video, convert to metres with the same calibration, and save as `ground_truth.json`.
3. Run `python -m tactics.evaluate tracking.json ground_truth.json --gate 2.0 --json results.json` (and `--gate 1.0`, `--gate 3.0`).
4. Record precision, recall, F1 and position error in `docs/EVALUATION.md`.

On the **synthetic test clip** (`tests/make_synthetic_clip.py`, clean colours, no occlusion) the browser tracker's median position error was well under 1 m. That only shows the code works end to end. It says nothing about real footage, which is harder.
