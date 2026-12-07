"""Unit tests for web/videotrack.js (pure functions) run through Node. Skipped when Node is missing."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(not NODE, reason="node not installed")


def run_js(code: str):
    full = "const VT=require(%s);\n%s" % (json.dumps(str(ROOT / "web" / "videotrack.js")), code)
    out = subprocess.run([NODE, "-e", full], capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def test_homography_round_trip():
    r = run_js("""
      const src=[[10,20],[300,25],[320,200],[5,210]], dst=[[0,0],[105,0],[105,68],[0,68]];
      const H=VT.homography(src,dst), out=src.map(p=>VT.applyH(H,p[0],p[1])), Hi=VT.invert3(H), back=VT.applyH(Hi,52.5,34);
      console.log(JSON.stringify({err:Math.max(...out.map((o,i)=>Math.hypot(o[0]-dst[i][0],o[1]-dst[i][1]))),back}));""")
    assert r["err"] < 1e-6


def test_degenerate_calibration_is_rejected():
    r = run_js("""
      let msg='';try{VT.homography([[0,0],[1,1],[2,2],[3,3]],[[0,0],[105,0],[105,68],[0,68]])}catch(e){msg=e.message}
      console.log(JSON.stringify({msg}));""")
    assert "degenerate" in r["msg"]


TEAMS_JS = """
  const fps=10, N=60, rnd=(()=>{let s=7;return()=>{s=(s*16807)%2147483647;return s/2147483647}})();
  const mk=(x,y,vx,vy,col)=>({x,y,vx,vy,col}); const P=[];
  for(let i=0;i<11;i++)P.push(mk(30+rnd()*40,8+rnd()*50,(rnd()-.5)*3,(rnd()-.5)*3,[215,40,40]));      // red
  for(let i=0;i<11;i++)P.push(mk(30+rnd()*40,8+rnd()*50,(rnd()-.5)*3,(rnd()-.5)*3,[45,150,60]));      // green kit
  const KEEP=mk(4,34,0,0.6,[240,150,30]), REF=mk(50,30,2,1.5,[235,220,35]);                           // keeper (orange) near the left goal, referee roaming
  const frames=[];
  for(let f=0;f<N;f++){const dets=[];
    for(const p of P.concat([KEEP,REF])){p.x+=p.vx/fps;p.y+=p.vy/fps;if(p.x<8&&p!==KEEP||p.x>95)p.vx*=-1;if(p.y<3||p.y>65)p.vy*=-1;
      if(f%7===3&&rnd()<0.3)continue;                                                                    // missed detections
      dets.push({x:p.x+(rnd()-.5)*.3,y:p.y+(rnd()-.5)*.3,col:p.col.map(v=>v+(rnd()-.5)*20)});}
    frames.push({t:f/fps,dets});}
  const res=VT.buildTracking(frames,fps);
"""


def test_two_teams_keeper_and_referee():
    r = run_js(TEAMS_JS + """
      const team=[0,1].map(k=>new Set(res.frames.flatMap(f=>f.players.filter(p=>p.team===k).map(p=>p.id))).size);
      console.log(JSON.stringify({team,kits:res.kits,keepers:res.stats.keepers,referees:res.stats.referees,refKit:res.refereeKit,maxOn:res.stats.maxOnScreen}));""")
    assert max(r["maxOn"]) <= 12 and min(r["maxOn"]) >= 10       # eleven per team, plus at most the keeper
    assert r["keepers"] == 1
    assert r["referees"] >= 1                                   # referee is kept out of both teams
    reds = {r["kits"][0], r["kits"][1]}
    assert any(k[1:3] > "b0" for k in reds)                     # one kit is clearly red
    assert any(int(k[3:5], 16) > 120 and int(k[1:3], 16) < 120 for k in reds)    # the other is green-ish


def test_players_do_not_pop_in_and_out():
    r = run_js(TEAMS_JS + """
      let gaps=0;const seen={};
      res.frames.forEach((f,i)=>f.players.forEach(p=>{const k=p.team+':'+p.id;if(seen[k]!==undefined&&i-seen[k]>1)gaps++;seen[k]=i;}));
      console.log(JSON.stringify({gaps,ids:Object.keys(seen).length}));""")
    assert r["gaps"] == 0                                       # gaps from missed detections are filled
    assert r["ids"] <= 23


def test_zoom_and_pan_motion_matrix():
    r = run_js("""
      const m={s:1.1,tx:6,ty:-2}, M=VT.mul3([1,0,0,0,1,0,0,0,1],[1,0,0,0,1,0,0,0,1]);
      const w=1280,h=720,cx=w/2,cy=h/2,q=[300,200], qn=[1.1*(q[0]-cx)+cx+6,1.1*(q[1]-cy)+cy-2];
      const Mat=[1/m.s,0,cx-(cx+m.tx)/m.s,0,1/m.s,cy-(cy+m.ty)/m.s,0,0,1], back=VT.applyH(Mat,qn[0],qn[1]);
      console.log(JSON.stringify({back}));""")
    assert abs(r["back"][0] - 300) < 1e-6 and abs(r["back"][1] - 200) < 1e-6
