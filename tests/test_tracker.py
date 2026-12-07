"""tactics.tracker: teams, keeper, referee, kit colours, no popping (numpy only; no YOLO needed)."""
import numpy as np
import pytest

from tactics.geometry import FEATURES, feature_points, homography_dlt, apply_homography
from tactics.tracker import build_tracking, kit_colour


def scene(n=60, fps=10, seed=7, green=False):
    rng = np.random.default_rng(seed)
    kit = [(215, 40, 40), (45, 150, 60) if green else (40, 60, 215)]
    P = [dict(x=30 + rng.random() * 40, y=8 + rng.random() * 50, vx=(rng.random() - .5) * 3, vy=(rng.random() - .5) * 3, col=kit[k // 11]) for k in range(22)]
    keeper = dict(x=4.0, y=34.0, vx=0.0, vy=0.6, col=(240, 150, 30))
    ref = dict(x=50.0, y=30.0, vx=2.0, vy=1.5, col=(235, 220, 35))
    frames = []
    for f in range(n):
        dets = []
        for p in P + [keeper, ref]:
            p["x"] += p["vx"] / fps
            p["y"] += p["vy"] / fps
            if (p is not keeper and p["x"] < 8) or p["x"] > 95:
                p["vx"] *= -1
            if p["y"] < 3 or p["y"] > 65:
                p["vy"] *= -1
            if f % 7 == 3 and rng.random() < .3:
                continue                                        # a missed detection
            dets.append(dict(x=p["x"] + (rng.random() - .5) * .3, y=p["y"] + (rng.random() - .5) * .3,
                             col=[v + (rng.random() - .5) * 20 for v in p["col"]], edge=False))
        frames.append(dict(t=f / fps, dets=dets, ball=None))
    return frames


@pytest.mark.parametrize("green", [False, True])
def test_teams_keeper_referee_and_kits(green):
    out = build_tracking(scene(green=green), 10)
    s = out["stats"]
    assert 10 <= min(s["maxOnScreen"]) and max(s["maxOnScreen"]) <= 12
    assert s["keepers"] == 1 and s["referees"] >= 1
    k = [tuple(int(h[i:i + 2], 16) for i in (1, 3, 5)) for h in out["kits"]]
    assert any(c[0] > 170 and c[1] < 90 for c in k)                      # a red kit
    other = max(k, key=lambda c: c[2] if not green else c[1])
    assert (other[1] > 110 and other[0] < 110) if green else (other[2] > 150)


def test_no_gaps_and_no_teleporting_ids():
    out = build_tracking(scene(), 10)
    seen, gaps = {}, 0
    prev = {}
    for i, f in enumerate(out["frames"]):
        for p in f["players"]:
            key = (p["team"], p["id"])
            if key in seen and i - seen[key] > 1:
                gaps += 1
            if key in prev and i - seen[key] == 1:
                assert np.hypot(p["x"] - prev[key][0], p["y"] - prev[key][1]) < 3     # no glide between two people
            seen[key] = i
            prev[key] = (p["x"], p["y"])
    assert gaps == 0


def test_kit_colour_ignores_grass_skin_and_shadow():
    rng = np.random.default_rng(1)
    crop = np.zeros((20, 10, 3), np.uint8)
    crop[:] = (200, 190, 40)                                            # yellow shirt
    crop[:4] = (60, 120, 50)                                            # grass at the top of the crop
    crop[16:] = (20, 20, 20)                                            # dark shorts
    crop[8:10, :3] = (200, 150, 120)                                    # an arm
    c = kit_colour(crop, grass=(60, 120, 50))
    assert c[0] > 180 and c[1] > 170 and c[2] < 80


def test_feature_names_and_calibration():
    names = ["Centre circle: top", "Centre circle: right", "Centre circle: bottom", "Centre circle: left"]
    world = feature_points(names)
    pix = [(400, 180), (655, 270), (270, 398), (38, 305)]
    h = homography_dlt(pix, world)
    assert np.allclose(apply_homography(h, pix), world, atol=1e-6)
    assert "Corner: top-left" in FEATURES and len(FEATURES) >= 28
