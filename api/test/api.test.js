// End-to-end over the real route handlers, with the in-memory store and a
// fake blob store. Run: npm test
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Readable } from "node:stream";

const CODES = { alice: "abcd-efgh-jkmn-pqrs", bob: "zzzz-yyyy-xxxx-wwww" };
const hash = (c) => crypto.createHash("sha256").update(c.replace(/-/g, "")).digest("hex");
Object.assign(process.env, {
  PASSCODES: JSON.stringify(Object.fromEntries(Object.entries(CODES).map(([k, v]) => [k, hash(v)]))),
  SESSION_SECRET: "s".repeat(40),
  WORKER_TOKEN: "w".repeat(40),
  ALLOWED_ORIGINS: "https://me.github.io",
  ADMINS: "alice",
  BLOB_FAKE: "1",
});

const { resetMemoryStore } = await import("../lib/store.js");
const routes = {
  login: (await import("../api/login.js")).default,
  me: (await import("../api/me.js")).default,
  jobs: (await import("../api/jobs.js")).default,
  claim: (await import("../api/worker/claim.js")).default,
  update: (await import("../api/worker/update.js")).default,
  upload: (await import("../api/worker/upload.js")).default,
};

async function call(name, { method = "GET", body, token, url = "/", origin, ip = "1.2.3.4" } = {}) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  Object.assign(req, { method, url, headers: { "x-forwarded-for": ip } });
  if (token) req.headers.authorization = `Bearer ${token}`;
  if (origin) req.headers.origin = origin;
  const res = { headers: {}, statusCode: 200, writableEnded: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(b) { this.body = b ? JSON.parse(b) : null; this.writableEnded = true; } };
  await routes[name](req, res);
  return res;
}
const login = async (who) => (await call("login", { method: "POST", body: { code: CODES[who] } })).body.token;
const W = "w".repeat(40);
const submit = (token, extra = {}) => call("jobs", { method: "POST", token,
  body: { pipeline: "chalktalk_viral", prompt: "Why potholes keep coming back every spring", ...extra } });

beforeEach(() => resetMemoryStore());

test("a passcode signs a person in; case and dashes do not matter", async () => {
  const r = await call("login", { method: "POST", body: { code: " ABCDEFGHJKMNPQRS " } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.user, "alice");
  assert.equal((await call("login", { method: "POST", body: { code: "nope" } })).statusCode, 401);
});

test("logins are rate limited per IP", async () => {
  for (let i = 0; i < 10; i++) await call("login", { method: "POST", body: { code: "x" }, ip: "9.9.9.9" });
  const r = await call("login", { method: "POST", body: { code: CODES.alice }, ip: "9.9.9.9" });
  assert.equal(r.statusCode, 429);
});

test("nothing works without a session, and a forged one is refused", async () => {
  assert.equal((await call("jobs")).statusCode, 401);
  const t = await login("bob");
  const [body] = t.split(".");
  const forged = Buffer.from(JSON.stringify({ u: "alice", exp: Date.now() + 1e6 })).toString("base64url");
  assert.equal((await call("jobs", { token: `${forged}.${t.split(".")[1]}` })).statusCode, 401);
  assert.equal((await call("jobs", { token: `${body}.x` })).statusCode, 401);
});

test("revoking a passcode ends that person's session", async () => {
  const t = await login("bob");
  const saved = process.env.PASSCODES;
  process.env.PASSCODES = JSON.stringify({ alice: hash(CODES.alice) });
  assert.equal((await call("me", { token: t })).statusCode, 401);
  process.env.PASSCODES = saved;
});

test("CORS answers only the configured origin", async () => {
  const ok = await call("me", { method: "OPTIONS", origin: "https://me.github.io" });
  assert.equal(ok.statusCode, 204);
  assert.equal(ok.headers["access-control-allow-origin"], "https://me.github.io");
  const bad = await call("me", { method: "OPTIONS", origin: "https://evil.example" });
  assert.equal(bad.headers["access-control-allow-origin"], undefined);
});

test("full flow: queue -> claim -> progress -> upload -> done -> signed link", async () => {
  const t = await login("bob");
  const j = (await submit(t, { options: { lang: "hi" } })).body.job;
  assert.equal(j.status, "queued");
  assert.deepEqual(j.options, { lang: "hi" });

  assert.equal((await call("claim", { method: "POST", body: {} })).statusCode, 401);
  const c = await call("claim", { method: "POST", token: W,
    body: { worker: "dgx", pipelines: ["chalktalk_viral", "motion_clip"] } });
  assert.equal(c.body.job.id, j.id);
  assert.equal(c.body.job.prompt, "Why potholes keep coming back every spring");

  const u = await call("update", { method: "POST", token: W, body: { id: j.id, progress: "rendering", log: "frame 10" } });
  assert.equal(u.body.cancel, false);
  const early = await call("update", { method: "POST", token: W, body: { id: j.id, status: "done", video: "videos/bob/other.mp4" } });
  assert.equal(early.statusCode, 400);

  const up = await call("upload", { method: "POST", token: W, body: { id: j.id } });
  assert.equal(up.body.pathname, `videos/bob/${j.id}.mp4`);
  assert.equal(up.body.method, "PUT");
  await call("update", { method: "POST", token: W, body: { id: j.id, status: "done", video: up.body.pathname, bytes: 123 } });

  const got = (await call("jobs", { token: t, url: `/?id=${j.id}` })).body.job;
  assert.equal(got.status, "done");
  assert.match(got.videoUrl, /^https:\/\/blob\.test\/get\/videos\/bob\//);
  assert.equal(got.leaseUntil, undefined);
});

test("people see only their own jobs; an admin can see everyone's", async () => {
  const b = await login("bob");
  const a = await login("alice");
  const j = (await submit(b)).body.job;
  assert.equal((await call("jobs", { token: a, url: "/" })).body.jobs.length, 0);
  assert.equal((await call("jobs", { token: a, url: "/?all=1" })).body.jobs.length, 1);
  const b2 = (await call("jobs", { token: b, url: "/?all=1" })).body.jobs;
  assert.equal(b2.length, 1);                       // ?all is ignored for non-admins
  // bob cannot read or cancel alice's job
  const aj = (await submit(a)).body.job;
  assert.equal((await call("jobs", { token: b, url: `/?id=${aj.id}` })).statusCode, 404);
  assert.equal((await call("jobs", { token: b, method: "DELETE", url: `/?id=${aj.id}` })).statusCode, 404);
  assert.ok(j.id);
});

test("limits: two active jobs per person, and a prompt must say something", async () => {
  const t = await login("bob");
  assert.equal((await submit(t, { prompt: "hi" })).statusCode, 400);
  assert.equal((await submit(t, { pipeline: "rm -rf" })).statusCode, 400);
  assert.equal((await submit(t, { options: { lang: "fr" } })).statusCode, 400);
  await submit(t);
  await submit(t);
  assert.equal((await submit(t)).statusCode, 429);
});

test("oldest job first across pipelines; a worker only gets pipelines it runs", async () => {
  const a = await login("alice");
  const b = await login("bob");
  const first = (await submit(a, { pipeline: "motion_clip" })).body.job;
  const second = (await submit(b)).body.job;
  const only = await call("claim", { method: "POST", token: W, body: { pipelines: ["chalktalk_viral"] } });
  assert.equal(only.body.job.id, second.id);
  const next = await call("claim", { method: "POST", token: W, body: { pipelines: ["chalktalk_viral", "motion_clip"] } });
  assert.equal(next.body.job.id, first.id);
});

test("a busy worker gets nothing; once online it rejects pipelines it lacks", async () => {
  const t = await login("bob");
  await submit(t);
  const busy = await call("claim", { method: "POST", token: W, body: { pipelines: ["chalktalk_viral"], busy: true } });
  assert.equal(busy.body.job, null);
  const me = (await call("me", { token: t })).body;
  assert.equal(me.worker.online, true);
  assert.equal(me.pipelines.find((p) => p.id === "dgx_rich_reel").available, false);
  assert.equal((await submit(t, { pipeline: "dgx_rich_reel" })).statusCode, 409);
});

test("cancel: a queued job leaves the queue; a running one tells the worker to stop", async () => {
  const t = await login("bob");
  const q = (await submit(t)).body.job;
  const c = await call("jobs", { token: t, method: "DELETE", url: `/?id=${q.id}` });
  assert.equal(c.body.job.status, "cancelled");
  assert.equal((await call("claim", { method: "POST", token: W, body: { pipelines: ["chalktalk_viral"] } })).body.job, null);

  const r = (await submit(t)).body.job;
  await call("claim", { method: "POST", token: W, body: { pipelines: ["chalktalk_viral"] } });
  await call("jobs", { token: t, method: "DELETE", url: `/?id=${r.id}` });
  const u = await call("update", { method: "POST", token: W, body: { id: r.id, progress: "x" } });
  assert.equal(u.body.cancel, true);
});

test("a job whose worker vanished is failed, not left running forever", async () => {
  const jobs = await import("../lib/jobs.js");
  const t = await login("bob");
  const j = (await submit(t)).body.job;
  const now = Date.now();
  await jobs.claim({ pipelines: ["chalktalk_viral"] }, now);
  await jobs.sweep(now + 21 * 60_000);
  assert.equal((await jobs.getJob(j.id)).status, "failed");
});
