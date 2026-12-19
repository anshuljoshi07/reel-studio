# Reel Studio

A passcode-protected web page for requesting videos. People type a prompt and pick a pipeline. The DGX generates the video and they watch or download it from the same page. They don't need any compute of their own.

```
GitHub Pages (web/)  ──HTTPS──▶  Vercel API (api/)  ◀──HTTPS, outbound only──  DGX worker (worker/)
  the page people use            passcodes, job queue,                         polls for jobs, runs the
                                 private video storage                         pipeline, uploads the mp4
```

- **The DGX is never exposed.** The worker only makes outbound requests to the API, so the DGX needs no open port and no tunnel.
- **Each person has their own passcode.** Only a hash of each code is stored. You can revoke one person without affecting anyone else, and every job records who asked for it.
- **Videos are private.** They live in a private Vercel Blob store. Viewers get signed links that expire after an hour. The worker gets a signed upload URL for one file and never holds the storage key.
- **Limits:**
  - each person can have 2 jobs queued or running at once, and 10 per day
  - prompts can be up to 2,000 characters
  - logins are limited to 10 tries per IP every 15 minutes

  All of these can be changed with environment variables.
- **Prompts never reach a shell.** Every pipeline command is an argv list, and the prompt is substituted into it as plain text.

## Pipelines

| id | What it makes | Worker command (in `worker.example.json`) |
|---|---|---|
| `chalktalk_viral` | 20-35 s drawn reel, held to viral standards v1/v2 and the continuity gates | `python -m vidpipe.produce --mode=viral --backend=ollama` |
| `chalktalk_standard` | 2-2.5 min drawn explainer | `python -m vidpipe.produce --mode=standard --backend=ollama` |
| `dgx_rich_reel` | Image-generated storyboard reel | **disabled until you point it at the deployed rich-shot entry point**, which is not in the public repos |
| `motion_clip` | ~3 s text-to-video clip, 1280×720 | Noone-labs `run.py`: Z-Image keyframe, then Wan 2.2 TI2V |

The page greys out any pipeline the worker doesn't report, so people only see options that can run right now. `motion_clip` uses `run.py`, which runs Wan 2.2. The LTX 2.5 graphs in `native-ltx/` and `film-comfy/` take structured scene contracts rather than one prompt, so wiring them up needs its own adapter. Add one as another entry in `worker.json`.

## Set up

### 1. Make the passcodes and secrets

```sh
node tools/passcode.mjs alice bob carol    # prints each code ONCE, then PASSCODES=...
node tools/passcode.mjs --secret           # run twice: SESSION_SECRET and WORKER_TOKEN
```

Send each person their own code privately. Dashes and capital letters don't matter when they type it.

### 2. Deploy the API to Vercel

1. Create a Vercel project from this repo with **Root Directory** set to `api`.
2. Under **Storage**, connect a **Blob** store with **Private** access, and an **Upstash Redis** store. Vercel then adds `BLOB_READ_WRITE_TOKEN` and `KV_REST_API_URL` / `KV_REST_API_TOKEN` for you.
3. Set the variables listed in [`api/.env.example`](api/.env.example): `PASSCODES`, `ADMINS`, `SESSION_SECRET`, `WORKER_TOKEN` and `ALLOWED_ORIGINS=https://<github-user>.github.io`.
4. Deploy, then check that `https://<project>.vercel.app/api/health` returns `{"ok":true}`.

### 3. Deploy the page to GitHub Pages

1. Go to **Settings → Pages → Source** and choose **GitHub Actions**.
2. Go to **Settings → Secrets and variables → Actions → Variables** and add `API_BASE=https://<project>.vercel.app`.
3. Push to `main`. The workflow writes `API_BASE` into the page and restricts the page's security policy to that API.

GitHub Pages is free only for public repositories. Nothing secret is in this repo: the passcodes, tokens and store keys live in Vercel and on the DGX.

### 4. Run the worker on the DGX

```sh
sudo mkdir -p /srv/reel-studio /etc/reel-studio
cp -r worker /srv/reel-studio/
cp /srv/reel-studio/worker/worker.example.json /srv/reel-studio/worker/worker.json   # then fix the paths
printf 'REEL_STUDIO_API=https://<project>.vercel.app\nREEL_STUDIO_WORKER_TOKEN=<WORKER_TOKEN>\n' \
  | sudo tee /etc/reel-studio/worker.env && sudo chmod 600 /etc/reel-studio/worker.env
python3 /srv/reel-studio/worker/worker.py --config /srv/reel-studio/worker/worker.json --once  # try one job
sudo cp /srv/reel-studio/worker/reel-studio-worker.service /etc/systemd/system/          # set User=
sudo systemctl enable --now reel-studio-worker
```

The worker needs only Python 3 and network access to Vercel. Each pipeline still needs its own setup on the DGX:

- **ChalkTalk:** its virtualenv, Kokoro, Playwright Chromium, ffmpeg and Ollama with the authoring model. Setting `OLLAMA_SSH=""` makes it talk to the local Ollama.
- **Noone-labs:** the ComfyUI install that `run.py` expects.

Each job runs in `jobs/<id>/` with `job.json` and a full `run.log`. The last 80 lines of the log are shown on the page.

## Managing it

- **Revoke someone:** remove their name from `PASSCODES` and redeploy. Their open sessions stop working too.
- **Add someone:** `node tools/passcode.mjs dave --into '<current PASSCODES>'`.
- **Admins** (`ADMINS`) can tick "Everyone's" on the page to see every job, including who asked for it.
- **DGX offline:** jobs wait in the queue and the page says so. A running job whose worker stops checking in for 20 minutes is marked failed.
- **Cancel:** a queued job leaves the queue immediately. A running one is stopped at the worker's next check-in (within 30 s).
- **Storage:** job records expire after 30 days. Blob videos stay until you delete them; you can set a lifecycle rule in the Blob store.

## Try it locally

```sh
cd api && npm install && npm test && cd ..
node tools/dev-server.mjs        # page + API on http://localhost:3000, prints test passcodes
REEL_STUDIO_API=http://localhost:3000 REEL_STUDIO_WORKER_TOKEN=dev-worker-token-dev-worker-token-0000 \
  python3 worker/worker.py --config worker/worker.json
```

The dev server keeps everything in memory and stores videos in a temporary folder.
