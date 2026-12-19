# Running the Reel Studio worker on the DGX

Reel Studio lets people request videos from a web page (https://anshuljoshi07.github.io/reel-studio/). The page and its API run on GitHub Pages and Vercel, and both are already live. To actually generate videos, a small worker has to run on the DGX. This guide sets it up, in about 30-60 minutes.

**What the worker does.** Every 10 seconds it asks `https://reel-studio-api.vercel.app` for the oldest waiting job. When it gets one, it runs that pipeline's command, sends progress and the last 80 log lines, uploads the finished mp4 to a signed URL, and marks the job done. It runs one job at a time.

**What it needs from the DGX:**
- **Outbound HTTPS only.** No open port, no tunnel and no inbound access.
- **Python 3.** The worker uses only the standard library, so there's nothing to install for it.
- **A working setup for each pipeline it runs.** See the table in step 3.

You'll receive two values separately, through a private channel, for `/etc/reel-studio/worker.env`:

```
REEL_STUDIO_API=https://reel-studio-api.vercel.app
REEL_STUDIO_WORKER_TOKEN=<sent separately - never commit or paste it anywhere public>
```

## 1. Get the worker

```sh
sudo mkdir -p /srv/reel-studio && sudo chown "$USER" /srv/reel-studio
git clone https://github.com/anshuljoshi07/reel-studio /srv/reel-studio
cd /srv/reel-studio/worker
cp worker.example.json worker.json
```

## 2. Store the token

```sh
sudo mkdir -p /etc/reel-studio
sudo tee /etc/reel-studio/worker.env >/dev/null <<'EOF'
REEL_STUDIO_API=https://reel-studio-api.vercel.app
REEL_STUDIO_WORKER_TOKEN=PASTE_THE_TOKEN_HERE
EOF
sudo chown "$USER" /etc/reel-studio/worker.env && chmod 600 /etc/reel-studio/worker.env
```

## 3. Point `worker.json` at the real pipelines

Edit `/srv/reel-studio/worker/worker.json`. Each entry under `pipelines` defines one option on the web page.

- Fix the `cwd`, `cmd` and `output` paths for this machine.
- Set `"enabled": false` on any pipeline the DGX can't run yet. The page then greys that option out, and nobody can queue jobs the worker would never pick up.
- Set `jobs_dir` to a folder with plenty of disk space, for example `/srv/reel-studio/jobs`.

| Pipeline id | Command it runs | Needs on the DGX |
|---|---|---|
| `chalktalk_viral`, `chalktalk_standard` | `python -m vidpipe.produce --subject=... --mode=viral\|standard --backend=ollama --slug=...` in the chalktalk checkout. The video is `<project>/out.mp4`, read from the JSON that `produce` prints. | The chalktalk checkout on the **`viral-mode` branch** (it adds `--mode`) and its Python env with Kokoro, Playwright Chromium and ffmpeg. Ollama must serve the authoring model (`OLLAMA_MODEL`, default `qwen3.8:27b`). The env sets `OLLAMA_SSH=""` so it talks to `OLLAMA_HOST` directly. |
| `motion_clip` | Noone-labs `run.py --config=<job>/shots.json --shot=<slug>`. The video is `deliverables/<slug>_720p.mp4`. | The ComfyUI install `run.py` expects (`~/Documents/Pro/LocalGen`), with the Z-Image and Wan 2.2 TI2V models. `run.py` waits for the shared ComfyUI to be idle and for 32 GiB of free RAM. |
| `dgx_rich_reel` | **Disabled.** Replace `cmd` with the deployed rich-shot entry point (private, not in the public repos), which must take the prompt and leave one mp4. | The rich-shot component and its configuration. |

Before running a pipeline through the worker, test it by hand with that pipeline's own command, for example:

```sh
cd /path/to/chalktalk && .venv/bin/python -m vidpipe.produce \
  --subject="Why potholes keep coming back" --mode=viral --lang=en --backend=ollama --slug=rstest
```

The placeholders the worker fills in are `{prompt}`, `{lang}`, `{job_id}`, `{job_dir}` and `{slug}`, where `{slug}` is `rs<job_id>` with no hyphens. The prompt is always passed as a single argument and never through a shell, so keep the `--subject={prompt}` form.

## 4. Try one job

Ask the owner to submit a short test from the web page: a **ChalkTalk viral reel**, which is the quickest. Then run the worker once in the foreground:

```sh
set -a; . /etc/reel-studio/worker.env; set +a
python3 /srv/reel-studio/worker/worker.py --config /srv/reel-studio/worker/worker.json --once
```

You should see `serving chalktalk_viral, ...`, then the job starting and then `done: ... (N MB)`. The web page shows the video. Each job's full log is in `jobs/<id>/run.log`.

If it fails:
- **`HTTP 401` on poll:** the token in `worker.env` is wrong.
- **`pipeline exited with code ...`:** read `jobs/<id>/run.log`. It's the pipeline itself failing, not the worker.
- **`no video was found`:** the `output` setting in `worker.json` doesn't match where that pipeline wrote its mp4.
- **`upload failed`:** send the message to the owner. The API signs uploads for one file at a time.

## 5. Keep it running

```sh
sudo cp /srv/reel-studio/worker/reel-studio-worker.service /etc/systemd/system/
sudo sed -i "s/^User=CHANGE_ME/User=$USER/" /etc/systemd/system/reel-studio-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now reel-studio-worker
journalctl -u reel-studio-worker -f      # watch it
```

- `sudo systemctl stop reel-studio-worker` stops it. A running job is ended and marked failed.
- While the worker is stopped, jobs wait in the queue and the page says the DGX is offline.
- A job is marked failed if the worker stops checking in for 20 minutes.
- To update the worker later: `cd /srv/reel-studio && git pull && sudo systemctl restart reel-studio-worker`. This keeps your `worker.json`, which git ignores.

## Please don't

- Don't commit `worker.json` or `worker.env`, or put the token anywhere public. If it leaks, tell the owner, who can replace it in Vercel.
- Don't expose the DGX or ComfyUI to the internet for this. The worker only needs outbound access.
- Don't switch on `dgx_rich_reel` until its command really produces an mp4 from a prompt.
