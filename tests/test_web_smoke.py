"""Browser smoke test for web/index.html.

Skipped automatically when Playwright or a Chrome binary is not available
(for example in CI). To run locally:

    pip install playwright pytest
    set CHROME_PATH=C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe   (Windows, if needed)
    python -m pytest tests/test_web_smoke.py

Set SAVE_SCREENSHOTS=1 to write evidence images to docs/img/.
"""
import os
import shutil
from pathlib import Path

import pytest

sync_api = pytest.importorskip("playwright.sync_api")

ROOT = Path(__file__).resolve().parent.parent
PAGE = (ROOT / "web" / "index.html").as_uri() + "?mode=2d"
TRACK = ROOT / "data" / "sample-tracking.json"
PLAN = ROOT / "data" / "sample-plan.json"
IMG = ROOT / "docs" / "img"


def _chrome():
    path = os.environ.get("CHROME_PATH") or shutil.which("google-chrome") or shutil.which("chrome") or shutil.which("chromium")
    if not path:
        pytest.skip("no Chrome/Chromium binary found (set CHROME_PATH)")
    return path


@pytest.fixture
def page():
    with sync_api.sync_playwright() as p:
        browser = p.chromium.launch(executable_path=_chrome(), headless=True, args=["--no-sandbox"])
        pg = browser.new_page(viewport={"width": 1400, "height": 900})
        pg.errors = []
        pg.on("pageerror", lambda e: pg.errors.append(str(e)))
        pg.goto(PAGE)
        pg.evaluate("clearBoard(); setView('top', true)")   # blank board, top-down camera, so pointer maths is simple
        yield pg
        browser.close()


def _load(pg, button, path):
    with pg.expect_file_chooser() as fc:
        pg.click(button)
    fc.value.set_files(str(path))


def _shot(pg, name):
    if os.environ.get("SAVE_SCREENSHOTS"):
        IMG.mkdir(parents=True, exist_ok=True)
        pg.screenshot(path=str(IMG / name))


def test_board_loads_with_default_formations_and_metrics(page):
    assert page.inner_text("#mw0") == "48.0" and page.inner_text("#md0") == "53.0" and page.inner_text("#ml0") == "25.0"
    _shot(page, "01-board.png")
    assert not page.errors


def test_keyframe_animation_actually_moves_players(page):
    page.click("#addKf")
    initial = float(page.inner_text("#ml0"))                # 25.0: default back line
    x0, y0 = page.evaluate("toPage(25, 58)")              # home right-back start position
    page.mouse.move(x0, y0)
    page.mouse.down()
    page.mouse.move(x0 + 200, y0 - 60, steps=5)
    page.mouse.up()
    page.click("#addKf")
    final = float(page.inner_text("#ml0"))                  # board shows the dragged state
    assert final > initial
    page.click("#play")
    page.wait_for_timeout(900)
    mid_u = page.evaluate("u")
    mid_line = float(page.inner_text("#ml0"))
    assert 0 < mid_u < 1 and not page.errors                # animation advanced between the keyframes
    assert initial < mid_line < final                       # players are part-way between the two keyframes


def test_tracking_replay_plays_and_updates_metrics(page):
    _load(page, "#loadTrack", TRACK)
    page.wait_for_function("document.querySelector('#back').hidden === false")
    start = page.inner_text("#ml0")
    page.evaluate("document.querySelector('#scrub').value = 900; document.querySelector('#scrub').dispatchEvent(new Event('input'))")
    assert page.inner_text("#ml0") != start                # home line stepped up by 90% of the replay
    assert not page.errors


def test_plan_overlay_shows_deviation_panel_and_signed_numbers(page):
    _load(page, "#loadTrack", TRACK)
    page.wait_for_function("document.querySelector('#back').hidden === false")
    _load(page, "#loadPlan", PLAN)
    page.wait_for_function("document.querySelector('#pvaBox').hidden === false")
    page.evaluate("document.querySelector('#scrub').value = 900; document.querySelector('#scrub').dispatchEvent(new Event('input'))")
    line = page.inner_text("#pl0")
    assert line.startswith(("+", "-")) and line != "-"     # signed number, not the empty placeholder
    _shot(page, "02-plan-vs-actual.png")
    assert not page.errors


def test_wrong_plan_offset_is_explained_not_blank(page):
    _load(page, "#loadTrack", TRACK)
    page.wait_for_function("document.querySelector('#back').hidden === false")
    _load(page, "#loadPlan", PLAN)
    page.fill("#planOff", "50")
    assert "no frame at this time" in page.inner_text("#pvaNote")


def test_key_moment_is_flagged_and_clicking_it_seeks(page):
    _load(page, "#loadTrack", TRACK)
    page.wait_for_function("document.querySelector('#back').hidden === false")
    _load(page, "#loadPlan", PLAN)
    page.wait_for_function("document.querySelector('#momCard').hidden === false")
    text = page.inner_text("#moments")
    assert "back line" in text and "than planned" in text
    page.click("#moments button")
    assert page.evaluate("u") > 0 and not page.errors


def test_drawing_tools_add_and_undo_annotations(page):
    x0, y0 = page.evaluate("toPage(30, 20)")
    page.click("[data-tool=pass]")
    page.mouse.move(x0, y0)
    page.mouse.down()
    page.mouse.move(x0 + 300, y0 + 100, steps=4)
    page.mouse.up()
    assert page.evaluate("ann.length") == 1
    page.click("#undo")
    assert page.evaluate("ann.length") == 0 and not page.errors


def test_demo_move_loads_and_plays_on_a_fresh_page():
    with sync_api.sync_playwright() as p:
        browser = p.chromium.launch(executable_path=_chrome(), headless=True, args=["--no-sandbox"])
        pg = browser.new_page(viewport={"width": 1400, "height": 900})
        errors = []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto(PAGE)
        assert pg.evaluate("frames.length") == 5          # the demo move is ready before the user does anything
        pg.click("#play")
        pg.wait_for_timeout(900)
        assert 0 < pg.evaluate("u") < 4 and not errors
        _shot(pg, "05-broadcast-view.png")
        browser.close()


def test_all_formations_have_eleven_players_on_pitch_and_info(page):
    bad = page.evaluate("""() => Object.entries(FORM).filter(([k, v]) =>
        v.length !== 11 || v.some(([d, y]) => d < 0 || d > 100 || y < 0 || y > 68)).map(([k]) => k)""")
    assert bad == []
    n = page.evaluate("Object.keys(FORM).length")
    assert n == 15
    missing = page.evaluate("Object.keys(FORM).filter(k => !FORM_INFO[k])")
    assert missing == []
    page.select_option("#fh", "3-2-4-1")
    assert "3-2-4-1" in page.inner_text("#fi")


def test_team_sizes_3_to_11_build_valid_boards(page):
    for n in range(3, 12):
        page.select_option("#size", str(n))
        assert page.evaluate("players.filter(p => p.num <= SIZE).length") == 2 * n
        bad = page.evaluate("players.filter(p => p.num <= SIZE && (isNaN(p.x) || p.x < 0 || p.x > 105 || p.y < 0 || p.y > 68)).length")
        assert bad == 0
    assert not page.errors


def test_set_pieces_build_phases_for_every_kind(page):
    page.click("#tabbar [data-tab=moves]")
    for kind in ["corner", "throw", "free", "goalkick", "penalty"]:
        page.select_option("#spKind", kind)
        page.click("#spBuild")
        assert page.evaluate("frames.length") >= 3 and page.evaluate("segs.length") == page.evaluate("frames.length") - 1
    assert not page.errors


def test_ball_flight_kick_and_heatmap_controls(page):
    page.evaluate("loadDemoMove()")
    page.click("#tabbar [data-tab=moves]")
    page.click("#chips button >> nth=0")
    page.click("#flightSeg [data-flight=lofted]")
    page.click("#kickSeg [data-kick=header]")
    assert page.evaluate("segs[0].flight") == "lofted" and page.evaluate("segs[0].kick") == "header"
    page.evaluate("document.querySelector('#showHeat').checked = true; document.querySelector('#showHeat').dispatchEvent(new Event('change'))")
    assert not page.errors


def test_motion_module_node_checks():
    node = shutil.which("node")
    if not node:
        pytest.skip("node not available")
    import subprocess
    code = ("const M=require('./web/motion.js');"
            "const f=[Array.from({length:23},(_,i)=>[10+i,20]),Array.from({length:23},(_,i)=>[30+i,20])];"
            "const s=[Object.assign(M.defaultSeg(),{flight:'lofted'})];"
            "const mid=M.ballState(f,s,.5);if(!(mid.z>0.5))throw 'lofted ball must rise';"
            "const g=M.ballState(f,[M.defaultSeg()],.5);if(g.z>0.5)throw 'ground ball must stay low';"
            "for(let n=3;n<=10;n++){if(M.genForm(n,M.SIZE_FORMS[n]?M.SIZE_FORMS[n][0]:'').length!==n)throw 'size '+n}")
    r = subprocess.run([node, "-e", code], cwd=ROOT, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


def test_cards_remove_player_and_reset_all_clears_everything(page):
    page.evaluate("selectPlayer(0, 4)")
    page.click("#evRow [data-ev=y]")
    assert page.evaluate("prof[0][3].ev.y") == 1 and page.evaluate("visible().some(p => p.team === 0 && p.num === 4)")
    page.click("#evRow [data-ev=y]")                      # second yellow becomes a red
    assert page.evaluate("prof[0][3].ev.r") == 1
    assert not page.evaluate("visible().some(p => p.team === 0 && p.num === 4)")
    assert "#4" in page.inner_text("#evList")
    page.once("dialog", lambda d: d.accept())
    page.click("#resetAll")
    assert page.evaluate("Object.keys(prof[0][3]).length") == 0 and page.evaluate("frames.length") == 0
    assert page.evaluate("visible().some(p => p.team === 0 && p.num === 4)")
    assert not page.errors


def test_help_tutorial_opens_and_closes(page):
    page.click("#helpBtn")
    assert page.is_visible("#help") and "Set pieces" in page.inner_text("#help")
    page.keyboard.press("Escape")
    assert not page.is_visible("#help")


def test_bottom_tabs_show_one_group_at_a_time(page):
    page.click("#tabbar [data-tab=analysis]")
    assert page.is_visible("#heatCard") and not page.is_visible("#ballCard")
    page.click("#tabbar [data-tab=players]")
    assert page.is_visible("#profCard") and not page.is_visible("#heatCard")
    page.click("#tabbar [data-tab=players]")              # clicking the active tab collapses the panel
    assert not page.is_visible("#profCard")


def test_goal_scores_updates_clock_and_summary(page):
    page.evaluate("loadDemoMove()")
    page.evaluate("u = 3.0; playing = true; tlMode = true; lastTs = performance.now(); requestAnimationFrame(tick)")
    page.wait_for_function("matchLog.length > 0", timeout=6000)
    assert page.inner_text("#hs0") == "1" and page.evaluate("matchLog[0].num") is not None
    page.click("#endMatch")
    assert page.is_visible("#summary") and "player of the match" in page.inner_text("#sPotm").lower()
    page.click("#sVote button >> nth=0")
    assert page.evaluate("Object.values(votes).reduce((a, b) => a + b, 0)") == 1
    page.click("#sClose")
    assert not page.errors


def test_match_clock_added_time_and_half_time(page):
    page.fill("#add1", "2")
    page.select_option("#clkRate", "180")
    page.evaluate("mc.sec = 2699; mc.extra = 0; mc.half = 1")
    page.click("#clkGo")
    page.wait_for_function("mc.sec >= 2700 && mc.extra > 0", timeout=4000)
    assert "45+" in page.inner_text("#hmin")
    page.wait_for_function("mc.half === 'HT'", timeout=4000)
    assert page.inner_text("#hper").lower() == "half time"


def test_follow_picker_and_formation_preview(page):
    page.evaluate("setMode3d(false)")
    page.select_option("#fh", "3-5-2")
    page.wait_for_timeout(700)
    assert page.evaluate("document.getElementById('fvis').width") > 0
    page.evaluate("openFollow()")
    assert page.is_visible("#followDlg") and page.locator("#fList button").count() == 22
    page.click("#fBall")
    assert page.evaluate("followT.kind") == "ball" and not page.errors


@pytest.mark.parametrize("mode", ["pan", "fixed", "zoom", "green"])
def test_video_only_tracking(page, tmp_path, mode):
    """Load a synthetic video only: two teams, referee left out, kit colours copied to the board, ball found, near ground truth."""
    import json
    import subprocess
    import sys
    pytest.importorskip("cv2")
    if not shutil.which("ffmpeg"):
        pytest.skip("ffmpeg needed to make the clip")
    subprocess.run([sys.executable, str(ROOT / "tests" / "make_synthetic_clip.py"), str(tmp_path), mode], check=True)
    gt = json.loads((tmp_path / "gt.json").read_text())
    page.set_input_files("#file", str(tmp_path / "syn.mp4"))
    page.wait_for_selector("#vtDlg:not([hidden])", timeout=20000)
    page.wait_for_timeout(500)
    page.select_option("#vtCam", "fixed" if mode == "fixed" else "pan")
    page.fill("#vtLen", "5")
    box = page.locator("#vtCv").bounding_box()
    for x, y in gt["clicks"]:
        page.mouse.click(box["x"] + x / 1280 * box["width"], box["y"] + y / 720 * box["height"])
    assert not page.is_disabled("#vtGo")
    page.click("#vtGo")
    page.wait_for_function("document.querySelector('#vtDlg').hidden", timeout=300000)
    tr = page.evaluate("track")
    assert tr["stats"]["tracks"][0] >= 8 and tr["stats"]["tracks"][1] >= 8
    assert tr["stats"]["cutAt"] is None
    errs, berrs, leaks = [], [], 0
    for f in tr["frames"]:
        i = round(f["t"] * gt["fps"])
        for p in f["players"]:
            d = min(((a - p["x"]) ** 2 + (b - p["y"]) ** 2) ** .5 for a, b in gt["gt"][i])
            errs.append(d)
            rx, ry = gt["ref"][i]
            leaks += (((rx - p["x"]) ** 2 + (ry - p["y"]) ** 2) ** .5 < d and d > 1.5)
        if f.get("ball"):
            berrs.append(((f["ball"]["x"] - gt["ball"][i][0]) ** 2 + (f["ball"]["y"] - gt["ball"][i][1]) ** 2) ** .5)
    errs.sort(); berrs.sort()
    assert errs[len(errs) // 2] < 1.5          # synthetic clip only: says nothing about real footage
    assert errs[int(len(errs) * 0.98)] < 4     # no wild jumps
    assert leaks <= max(1, 0.01 * len(errs))   # the referee is (almost) never shown as a player
    assert len(berrs) >= 10 and berrs[len(berrs) // 2] < 3
    assert page.input_value("#c0") == tr["kits"][0] and page.input_value("#c1") == tr["kits"][1]
    if mode == "green":
        kits = [tr["kits"][0], tr["kits"][1]]
        assert any(int(k[3:5], 16) > 100 and int(k[1:3], 16) < 110 for k in kits)   # a green kit was recognised
    assert "In view" in page.inner_text("#onscreen")
    assert not page.errors


def test_layout_tips_popout_reorder_dock(page):
    page.click("#tabbar button[data-tab=analysis]")
    page.locator("#heatCard .tipbtn").click()
    assert "heatmap" in page.inner_text("#tipPop").lower()
    page.mouse.click(5, 5)
    # pop out: card floats, stays visible after switching tab, and goes home when pressed again
    page.locator("#heatCard .popbtn").click()
    page.click("#tabbar button[data-tab=players]")
    assert page.is_visible("#heatCard") and page.evaluate("document.querySelector('#heatCard').classList.contains('float')")
    box = page.locator("#heatCard h3").bounding_box()
    page.mouse.move(box["x"] + 20, box["y"] + 8); page.mouse.down(); page.mouse.move(box["x"] - 200, box["y"] + 100, steps=4); page.mouse.up()
    assert page.locator("#heatCard").bounding_box()["x"] < box["x"] - 100
    page.locator("#heatCard .popbtn").click()
    assert not page.evaluate("document.querySelector('#heatCard').classList.contains('float')")
    assert page.evaluate("document.querySelector('#heatCard').parentElement.tagName") == "ASIDE"
    # reorder tabs and persist
    page.evaluate("tlMoveTab('replay', 0)")
    assert page.evaluate("[...document.querySelectorAll('#tabbar button[data-tab]')].map(b=>b.dataset.tab)")[0] == "replay"
    page.reload()
    assert page.evaluate("[...document.querySelectorAll('#tabbar button[data-tab]')].map(b=>b.dataset.tab)")[0] == "replay"
    # side dock
    page.click("#dockBtn"); page.click("#dockBtn")          # bottom -> bubbles -> side
    assert page.evaluate("document.body.classList.contains('dock-side')")
    assert page.locator("#tabbar").bounding_box()["x"] > 1000
    page.click("#dockBtn")
    assert not page.evaluate("document.body.classList.contains('dock-side')")
    assert not page.errors


def test_multiple_boards_bubbles_and_dock_cycle(page):
    page.once("dialog", lambda d: d.accept())
    # boards: add, edit, switch back and the first board keeps its own state
    assert page.evaluate("tlBoards.count()") == 1
    page.evaluate("document.querySelector('#hs0').textContent")
    before = page.evaluate("players.slice(0,22).map(p=>[Math.round(p.x),Math.round(p.y)])")
    page.click("#boardBar .badd")
    assert page.evaluate("tlBoards.count()") == 2 and page.evaluate("tlBoards.active()") == 1
    page.evaluate("players[3].x = 12; players[3].y = 12")
    page.locator("#boardBar .bchip").nth(0).locator("span").first.click()
    assert page.evaluate("players.slice(0,22).map(p=>[Math.round(p.x),Math.round(p.y)])") == before
    page.locator("#boardBar .bchip").nth(1).locator("span").first.click()
    assert round(page.evaluate("players[3].x")) == 12
    # duplicate then pin a picture
    page.locator("#boardBar .bchip").nth(1).locator("button").nth(1).click()
    assert page.evaluate("tlBoards.count()") == 3
    page.locator("#boardBar .bchip").nth(0).locator("button").nth(0).click()
    assert page.is_visible(".card.pin canvas")
    # bubbles: shrink a card to a circle and reopen it with a click
    page.click("#tabbar button[data-tab=analysis]")
    page.locator("#heatCard .minbtn").click()
    w = page.locator("#heatCard").bounding_box()["width"]
    assert w < 60
    page.locator("#heatCard").click()
    assert page.locator("#heatCard").bounding_box()["width"] > 200
    # dock cycles bottom -> bubbles -> side -> bottom
    cls = lambda: page.evaluate("document.body.className")
    page.click("#dockBtn"); assert "dock-bubble" in cls()
    assert page.locator("#tabbar button[data-tab=moves]").bounding_box()["width"] < 50
    page.click("#dockBtn"); assert "dock-side" in cls()
    page.click("#dockBtn"); assert "dock-" not in cls()
    assert not page.errors
