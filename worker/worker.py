#!/usr/bin/env python3
"""Reel Studio worker - runs on the DGX and pulls jobs from the Vercel API.

The DGX only makes OUTBOUND HTTPS requests: it is never exposed to the
internet. Every few seconds it polls the API for the oldest queued job it can
run, runs that pipeline's command, reports progress, uploads the finished mp4
to a signed URL, and marks the job done. One job at a time - the pipelines
share the GPU.

    export REEL_STUDIO_API=https://<project>.vercel.app
    export REEL_STUDIO_WORKER_TOKEN=...          # the API's WORKER_TOKEN
    python3 worker.py --config worker.json

Standard library only. Pipelines are configured in worker.json (see
worker.example.json): a command as an argv list - never a shell - with
placeholders, an optional file to write first, and where the video ends up.

Placeholders, substituted inside argv items, file contents and paths:
    {prompt} {lang} {job_id} {job_dir} {slug}
``{slug}`` is ``rs<job_id>``: safe for ChalkTalk (no hyphens).
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from pathlib import Path

POLL_S = 10
BEAT_S = 30
LOG_LINES = 80


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


class Api:
    def __init__(self, base, token):
        self.base = base.rstrip("/")
        self.token = token

    def post(self, path, body, timeout=30):
        req = urllib.request.Request(
            self.base + path, data=json.dumps(body).encode(), method="POST",
            headers={"content-type": "application/json",
                     "authorization": f"Bearer {self.token}",
                     "user-agent": "reel-studio-worker/1"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            raise RuntimeError(f"{path}: HTTP {e.code} {detail}") from None


# --------------------------------------------------------------------------
# configuration
# --------------------------------------------------------------------------

def fill(value, ctx):
    """Substitute {placeholders} in a string, list or dict - nothing else."""
    if isinstance(value, str):
        out = value
        for k, v in ctx.items():
            out = out.replace("{" + k + "}", str(v))
        return out
    if isinstance(value, list):
        return [fill(v, ctx) for v in value]
    if isinstance(value, dict):
        return {k: fill(v, ctx) for k, v in value.items()}
    return value


def load_config(path):
    cfg = json.loads(Path(path).read_text(encoding="utf-8"))
    pipes = {k: v for k, v in cfg.get("pipelines", {}).items()
             if v.get("enabled", True) and not k.startswith("_")}
    for name, p in pipes.items():
        if not isinstance(p.get("cmd"), list) or not p["cmd"]:
            raise SystemExit(f"{name}: cmd must be a non-empty argv list")
        if not p.get("output"):
            raise SystemExit(f"{name}: output is required")
    cfg["pipelines"] = pipes
    return cfg


def find_output(spec, ctx, stdout_tail, started):
    """Where the finished mp4 is. ``spec`` is one of:
      {"path": "..."}                      an exact path
      {"glob": "..."}                      newest match, made after the job started
      {"stdout_json": "key", "join": "out.mp4"}   a path printed as JSON on stdout
    """
    spec = fill(spec, ctx)
    if "path" in spec:
        p = Path(spec["path"])
        return p if p.is_file() else None
    if "glob" in spec:
        hits = [Path(h) for h in glob.glob(spec["glob"])]
        hits = [h for h in hits if h.is_file() and h.stat().st_mtime >= started - 1]
        return max(hits, key=lambda h: h.stat().st_mtime) if hits else None
    if "stdout_json" in spec:
        text = "\n".join(stdout_tail)
        # the LAST complete JSON object on stdout carrying the key
        for start in [i for i, ch in enumerate(text) if ch == "{"][::-1]:
            try:
                obj, _ = json.JSONDecoder().raw_decode(text[start:])
            except ValueError:
                continue
            if isinstance(obj, dict) and obj.get(spec["stdout_json"]):
                p = Path(obj[spec["stdout_json"]])
                p = p / spec["join"] if spec.get("join") else p
                return p if p.is_file() else None
        return None
    raise ValueError(f"unknown output spec {spec}")


# --------------------------------------------------------------------------
# one job
# --------------------------------------------------------------------------

def upload(api, job_id, path):
    target = api.post("/api/worker/upload", {"id": job_id})
    size = path.stat().st_size
    with path.open("rb") as f:
        req = urllib.request.Request(target["url"], data=f, method=target.get("method", "PUT"),
                                     headers={**target.get("headers", {}),
                                              "content-length": str(size)})
        try:
            with urllib.request.urlopen(req, timeout=3600) as r:
                r.read()
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"upload failed: HTTP {e.code} "
                               f"{e.read().decode('utf-8', 'replace')[:300]}") from None
    return target["pathname"], size


def probe_seconds(path):
    try:
        out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                              "-of", "default=nw=1:nk=1", str(path)],
                             capture_output=True, text=True, timeout=60)
        return round(float(out.stdout.strip()), 2)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def run_job(api, cfg, job, stop):
    jid = job["id"]
    pipe = cfg["pipelines"][job["pipeline"]]
    job_dir = Path(cfg.get("jobs_dir", "jobs")).resolve() / jid
    job_dir.mkdir(parents=True, exist_ok=True)
    ctx = {"prompt": job["prompt"], "lang": job.get("options", {}).get("lang", "en"),
           "job_id": jid, "job_dir": str(job_dir), "slug": f"rs{jid}"}
    (job_dir / "job.json").write_text(json.dumps(job, indent=1, ensure_ascii=False))

    for f in pipe.get("write", []):        # e.g. a one-shot config file
        dest = Path(fill(f["path"], ctx))
        dest.parent.mkdir(parents=True, exist_ok=True)
        body = fill(f["json"], ctx) if "json" in f else fill(f.get("text", ""), ctx)
        dest.write_text(json.dumps(body, indent=1, ensure_ascii=False)
                        if "json" in f else body, encoding="utf-8")

    argv = fill(pipe["cmd"], ctx)
    cwd = fill(pipe.get("cwd", str(job_dir)), ctx)
    env = dict(os.environ, **fill(pipe.get("env", {}), ctx))
    timeout = float(pipe.get("timeout_min", 120)) * 60
    log(f"[{jid}] {job['pipeline']}: {argv[0]} ... (cwd {cwd})")

    tail = deque(maxlen=LOG_LINES)
    started = time.time()
    with (job_dir / "run.log").open("w", encoding="utf-8") as logf:
        proc = subprocess.Popen(argv, cwd=cwd, env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, bufsize=1,
                                start_new_session=True)

        def pump():
            for line in proc.stdout:
                logf.write(line)
                logf.flush()
                tail.append(line.rstrip("\n"))
        reader = threading.Thread(target=pump, daemon=True)
        reader.start()

        cancelled = reason = None
        last_beat = 0.0
        while proc.poll() is None:
            time.sleep(1)
            if stop.is_set():
                reason = "worker shutting down"
            elif time.time() - started > timeout:
                reason = f"timed out after {timeout / 60:.0f} min"
            if time.time() - last_beat >= BEAT_S:
                last_beat = time.time()
                mins = (time.time() - started) / 60
                try:
                    r = api.post("/api/worker/update", {
                        "id": jid, "progress": f"generating - {mins:.0f} min",
                        "log": "\n".join(tail)})
                    if r.get("cancel"):
                        cancelled, reason = True, "cancelled by the requester"
                except Exception as e:                       # noqa: BLE001
                    log(f"[{jid}] heartbeat failed: {e}")
            if reason:
                log(f"[{jid}] stopping: {reason}")
                os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(30)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                break
        reader.join(5)

    text = "\n".join(tail)
    if reason:
        api.post("/api/worker/update", {"id": jid, "log": text,
                                        "status": "cancelled" if cancelled else "failed",
                                        "error": reason})
        return
    if proc.returncode != 0:
        api.post("/api/worker/update", {"id": jid, "log": text, "status": "failed",
                                        "error": f"pipeline exited with code {proc.returncode}"})
        return
    out = find_output(pipe["output"], ctx, list(tail), started)
    if not out:
        api.post("/api/worker/update", {"id": jid, "log": text, "status": "failed",
                                        "error": "the pipeline finished but no video was found"})
        return
    api.post("/api/worker/update", {"id": jid, "progress": "uploading", "log": text})
    pathname, size = upload(api, jid, out)
    api.post("/api/worker/update", {"id": jid, "status": "done", "video": pathname,
                                    "bytes": size, "seconds": probe_seconds(out), "log": text})
    log(f"[{jid}] done: {out} ({size / 1e6:.1f} MB)")


# --------------------------------------------------------------------------
# the loop
# --------------------------------------------------------------------------

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--config", default=str(Path(__file__).with_name("worker.json")))
    ap.add_argument("--once", action="store_true", help="run at most one job, then exit")
    a = ap.parse_args(argv)
    cfg = load_config(a.config)
    base = os.environ.get("REEL_STUDIO_API") or cfg.get("api")
    token = os.environ.get("REEL_STUDIO_WORKER_TOKEN")
    if not base or not token:
        raise SystemExit("set REEL_STUDIO_API and REEL_STUDIO_WORKER_TOKEN")
    api = Api(base, token)
    names = sorted(cfg["pipelines"])
    log(f"worker '{cfg.get('name', 'dgx')}' serving {', '.join(names) or '(nothing)'} from {base}")

    stop = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())

    while not stop.is_set():
        try:
            r = api.post("/api/worker/claim", {"worker": cfg.get("name", "dgx"),
                                               "pipelines": names, "busy": False})
            job = r.get("job")
        except Exception as e:                               # noqa: BLE001
            log(f"poll failed: {e}")
            job = None
        if job:
            try:
                run_job(api, cfg, job, stop)
            except Exception as e:                           # noqa: BLE001
                log(f"[{job['id']}] error: {e}")
                try:
                    api.post("/api/worker/update", {"id": job["id"], "status": "failed",
                                                    "error": f"worker error: {e}"})
                except Exception:                            # noqa: BLE001
                    pass
            if a.once:
                break
            continue
        stop.wait(POLL_S)
    log("worker stopped")


if __name__ == "__main__":
    sys.exit(main())
