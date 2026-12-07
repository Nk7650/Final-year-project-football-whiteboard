"""Local helper: serves the web board and runs YOLO tracking for videos sent from the page.

    python -m tactics.serve            # then open http://127.0.0.1:8765/
    python -m tactics.serve --port 9000 --model yolov8s.pt

The board works without this. With it running, the tracker window offers "Accurate (YOLO)": the page sends the video
to this program on YOUR computer (nothing leaves it), and gets the tracking back. Needs opencv-python and ultralytics.
"""
from __future__ import annotations

import argparse
import json
import re
import tempfile
import threading
import uuid
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WEB = Path(__file__).resolve().parent.parent / "web"
JOBS: dict[str, dict] = {}
DEFAULT_MODEL = "yolov8m.pt"


def _yolo_ok() -> bool:
    try:
        import cv2  # noqa: F401
        import ultralytics  # noqa: F401
        return True
    except Exception:
        return False


def _run_job(job_id: str, path: str, params: dict) -> None:
    from tactics.video_tracker import track_video
    job = JOBS[job_id]

    def progress(p, m):
        job["progress"], job["message"] = float(p), m

    try:
        result = track_video(path, params["clicks"], params["features"], camera=params.get("camera", "pan"),
                             start=float(params.get("start", 0)), length=float(params.get("length", 15)),
                             fps=float(params.get("fps", 10)), model=params.get("model") or DEFAULT_MODEL,
                             ignore_top=float(params.get("ignoreTop", 0.12)), progress=progress, cancel=lambda: job["cancel"])
        job.update(state="done", progress=1.0, message="Done", result=result)
    except Exception as e:                                      # report any failure to the page
        job.update(state="error", message=str(e) or e.__class__.__name__)
    finally:
        try:
            Path(path).unlink()
        except OSError:
            pass


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(WEB), **k)

    def log_message(self, fmt, *args):                          # keep the console quiet
        pass

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(HTTPStatus.NO_CONTENT)
        self._cors()
        self.end_headers()

    def do_GET(self):
        if self.path.startswith("/api/ping"):
            return self._json({"ok": True, "yolo": _yolo_ok(), "model": DEFAULT_MODEL, "version": 1})
        m = re.match(r"/api/job/([0-9a-f]+)", self.path)
        if m:
            j = JOBS.get(m.group(1))
            if not j:
                return self._json({"state": "error", "message": "Unknown job"}, 404)
            return self._json({k: v for k, v in j.items() if k != "cancel"})
        return super().do_GET()

    def do_POST(self):
        if self.path.startswith("/api/cancel/"):
            j = JOBS.get(self.path.rsplit("/", 1)[1])
            if j:
                j["cancel"] = True
            return self._json({"ok": True})
        if not self.path.startswith("/api/track"):
            return self._json({"error": "not found"}, 404)
        if not _yolo_ok():
            return self._json({"error": "YOLO is not installed. Run: pip install -r requirements.txt"}, 500)
        try:
            params = json.loads(self.headers.get("X-Params", "{}"))
            assert len(params["clicks"]) == 4 and len(params["features"]) == 4
        except Exception:
            return self._json({"error": "Bad parameters"}, 400)
        n = int(self.headers.get("Content-Length", 0))
        tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".mp4")
        left = n
        while left > 0:
            chunk = self.rfile.read(min(1 << 20, left))
            if not chunk:
                break
            tmp.write(chunk)
            left -= len(chunk)
        tmp.close()
        job_id = uuid.uuid4().hex[:12]
        JOBS[job_id] = {"state": "running", "progress": 0.0, "message": "Starting", "cancel": False}
        threading.Thread(target=_run_job, args=(job_id, tmp.name, params), daemon=True).start()
        return self._json({"job": job_id})


def main() -> None:
    global DEFAULT_MODEL
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--model", default=DEFAULT_MODEL, help="yolov8n.pt fastest, yolov8m.pt finds more small players")
    a = ap.parse_args()
    DEFAULT_MODEL = a.model
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    print(f"Tactics Lab helper running. Open http://127.0.0.1:{a.port}/  (YOLO {'ready' if _yolo_ok() else 'NOT installed'}). Ctrl+C to stop.")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
