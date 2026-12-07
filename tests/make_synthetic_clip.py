"""Make a synthetic fixed-camera clip (22 moving coloured boxes) plus ground truth, for testing the in-browser video tracker.
Usage: python make_synthetic_clip.py OUTDIR  -> OUTDIR/syn.mp4, OUTDIR/gt.json"""
import numpy as np, cv2, json, subprocess, sys, os
OUT=sys.argv[1] if len(sys.argv)>1 else '.'; os.makedirs(OUT,exist_ok=True); os.chdir(OUT)
W,H=640,360; FPS=10; DUR=12
# pitch corners (pitch metres) -> pixels (trapezoid)
src=np.float32([[0,0],[105,0],[105,68],[0,68]]); dst=np.float32([[130,90],[510,90],[610,330],[30,330]])
M=cv2.getPerspectiveTransform(src,dst)
rng=np.random.default_rng(3)
P=rng.uniform([5,5],[100,63],(22,2)); V=rng.uniform(-3,3,(22,2))
gt=[]
out=cv2.VideoWriter('raw.avi',cv2.VideoWriter_fourcc(*'MJPG'),FPS,(W,H))
bg=np.full((H,W,3),(40,120,50),np.uint8)
cv2.fillConvexPoly(bg,dst.astype(np.int32),(50,140,60))
for i in range(FPS*DUR):
    f=bg.copy()
    P+=V/FPS; 
    for k in range(22):
        for a in (0,1):
            if P[k,a]<2 or P[k,a]>(103 if a==0 else 66): V[k,a]*=-1
    P=np.clip(P,1,[104,67])
    fr=[]
    for k in range(22):
        px=cv2.perspectiveTransform(P[k].reshape(1,1,2).astype(np.float32),M)[0,0]
        # person height in px ~ 1.8m scale from local metre size
        p2=cv2.perspectiveTransform((P[k]+[1,0]).reshape(1,1,2).astype(np.float32),M)[0,0]
        sc=abs(p2[0]-px[0]); h=int(max(8,sc*1.8)); w=int(max(4,sc*0.6))
        col=(30,30,220) if k<11 else (230,60,30)
        cv2.rectangle(f,(int(px[0]-w/2),int(px[1]-h),),(int(px[0]+w/2),int(px[1])),col,-1)
        fr.append(P[k].tolist())
    gt.append(fr); out.write(f)
out.release(); json.dump({'fps':FPS,'gt':gt,'corners':dst.tolist()},open('gt.json','w'))
subprocess.run('ffmpeg -y -loglevel error -i raw.avi -c:v libx264 -pix_fmt yuv420p syn.mp4',shell=True)
