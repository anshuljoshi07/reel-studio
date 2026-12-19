// The job queue. One Redis list per pipeline (newest at the head), one record
// per job, a set of running jobs with leases, and a short history per person.
//
//   job:<id>            the job record
//   queue:<pipeline>    queued job ids, LPUSH new / RPOP oldest
//   running             ids a worker has claimed
//   user:<name>:jobs    that person's recent ids, newest first
//   daily:<name>:<day>  jobs submitted today
//   worker              the last worker heartbeat

import crypto from "node:crypto";
import { LIMITS, PIPELINES } from "./config.js";
import { HttpError } from "./http.js";
import { getStore } from "./store.js";
import { viewUrl } from "./blob.js";

const ACTIVE = new Set(["queued", "running"]);
const day = (now) => new Date(now).toISOString().slice(0, 10);
const newId = () => crypto.randomBytes(8).toString("hex"); // no hyphens: slugs split on "-"

export async function getJob(id) {
  if (!/^[0-9a-f]{16}$/.test(String(id || ""))) return null;
  return getStore().get(`job:${id}`);
}

async function save(job) {
  await getStore().set(`job:${job.id}`, job, { ex: 60 * 60 * 24 * 30 });
  return job;
}

function cleanOptions(pipeline, options) {
  const allowed = PIPELINES[pipeline].options;
  const out = {};
  for (const [k, choices] of Object.entries(allowed)) {
    const v = options?.[k] ?? choices[0];
    if (!choices.includes(v)) throw new HttpError(400, `${k} must be one of ${choices.join(", ")}`);
    out[k] = v;
  }
  return out;
}

export async function createJob(user, { pipeline, prompt, options }, now = Date.now()) {
  if (!PIPELINES[pipeline]) throw new HttpError(400, "unknown pipeline");
  prompt = String(prompt || "").replace(/\u0000/g, "").trim();
  if (prompt.length < 8) throw new HttpError(400, "describe the video in at least a few words");
  if (prompt.length > LIMITS.promptMax) throw new HttpError(400, `prompt is over ${LIMITS.promptMax} characters`);
  const opts = cleanOptions(pipeline, options);

  const worker = await workerStatus(now);
  if (worker.online && !worker.pipelines.includes(pipeline)) {
    throw new HttpError(409, "the DGX worker does not run this pipeline right now");
  }

  const s = getStore();
  const mine = await listJobs(user, false, now);
  const active = mine.filter((j) => ACTIVE.has(j.status)).length;
  if (active >= LIMITS.activePerUser) {
    throw new HttpError(429, `you already have ${active} jobs waiting or running`);
  }
  const used = await s.incrEx(`daily:${user}:${day(now)}`, 60 * 60 * 26);
  if (used > LIMITS.dailyPerUser) {
    throw new HttpError(429, `daily limit of ${LIMITS.dailyPerUser} videos reached`);
  }

  const job = {
    id: newId(), user, pipeline, prompt, options: opts,
    status: "queued", createdAt: now, updatedAt: now,
    progress: "waiting for the DGX", log: "",
  };
  await save(job);
  await s.lpush(`queue:${pipeline}`, job.id);
  await s.lpush(`user:${user}:jobs`, job.id);
  await s.sadd("users", user);
  await s.ltrim(`user:${user}:jobs`, 0, LIMITS.historyPerUser - 1);
  return job;
}

/** Fail running jobs whose worker stopped checking in. */
export async function sweep(now = Date.now()) {
  const s = getStore();
  for (const id of await s.smembers("running")) {
    const job = await getJob(id);
    if (!job || job.status !== "running") {
      await s.srem("running", id);
    } else if ((job.leaseUntil || 0) < now) {
      Object.assign(job, { status: "failed", error: "the DGX worker stopped responding", updatedAt: now });
      await save(job);
      await s.srem("running", id);
    }
  }
}

export async function listJobs(user, all = false, now = Date.now()) {
  const s = getStore();
  let ids;
  if (all) {
    const keys = Object.keys(PIPELINES);
    ids = [
      ...(await s.smembers("running")),
      ...(await Promise.all(keys.map((p) => s.lrange(`queue:${p}`, 0, -1)))).flat(),
    ];
    // admins also see everyone's recent history
    for (const name of await s.smembers("users")) ids.push(...(await s.lrange(`user:${name}:jobs`, 0, 19)));
  } else {
    ids = await s.lrange(`user:${user}:jobs`, 0, -1);
  }
  const jobs = (await Promise.all([...new Set(ids)].map(getJob))).filter(Boolean);
  jobs.sort((a, b) => b.createdAt - a.createdAt);
  // position in its pipeline's queue, oldest first
  for (const p of Object.keys(PIPELINES)) {
    const q = (await s.lrange(`queue:${p}`, 0, -1)).reverse();
    for (const j of jobs) if (j.pipeline === p && j.status === "queued") j.position = q.indexOf(j.id) + 1;
  }
  return jobs;
}

/** What a person may see of a job: a fresh signed link once it is done. */
export async function present(job, now = Date.now()) {
  const out = { ...job };
  delete out.leaseUntil;
  if (job.status === "done" && job.video) out.videoUrl = await viewUrl(job.video, now);
  return out;
}

export async function cancelJob(job, now = Date.now()) {
  const s = getStore();
  if (job.status === "queued") {
    await s.lrem(`queue:${job.pipeline}`, job.id);
    Object.assign(job, { status: "cancelled", updatedAt: now, progress: "cancelled" });
  } else if (job.status === "running") {
    Object.assign(job, { cancelRequested: true, updatedAt: now, progress: "cancelling..." });
  } else {
    throw new HttpError(409, `a ${job.status} job cannot be cancelled`);
  }
  return save(job);
}

// ------------------------------------------------------------------ worker --

export async function workerStatus(now = Date.now()) {
  const w = await getStore().get("worker");
  if (!w) return { online: false, pipelines: [], seenAt: null };
  return { ...w, online: now - w.seenAt < LIMITS.workerOfflineMs };
}

/** Heartbeat, then hand the worker the oldest queued job it can run. */
export async function claim({ worker, pipelines, busy }, now = Date.now()) {
  const s = getStore();
  const known = (pipelines || []).filter((p) => PIPELINES[p]);
  await s.set("worker", { name: String(worker || "dgx").slice(0, 40), pipelines: known, seenAt: now, busy: !!busy });
  await sweep(now);
  if (busy) return null;

  let best = null;
  for (const p of known) {
    const id = await s.lindex(`queue:${p}`, -1);
    const job = id && (await getJob(id));
    if (job && (!best || job.createdAt < best.createdAt)) best = job;
  }
  if (!best) return null;
  const id = await s.rpop(`queue:${best.pipeline}`);
  const job = id && (await getJob(id));
  if (!job || job.status !== "queued") return null;
  Object.assign(job, {
    status: "running", startedAt: now, updatedAt: now,
    leaseUntil: now + LIMITS.leaseMs, progress: "starting on the DGX",
  });
  await save(job);
  await s.sadd("running", job.id);
  return job;
}

export async function update(id, patch, now = Date.now()) {
  const job = await getJob(id);
  if (!job) throw new HttpError(404, "no such job");
  if (job.status !== "running") return { job, cancel: true };
  const s = getStore();
  job.updatedAt = now;
  job.leaseUntil = now + LIMITS.leaseMs;
  if (patch.progress) job.progress = String(patch.progress).slice(0, 200);
  if (patch.log) job.log = String(patch.log).slice(-6000);
  if (patch.status === "done") {
    if (!patch.video || patch.video !== videoPath(job)) throw new HttpError(400, "upload the video first");
    Object.assign(job, { status: "done", video: patch.video, progress: "done", finishedAt: now,
                         seconds: Number(patch.seconds) || null, bytes: Number(patch.bytes) || null });
    await s.srem("running", id);
  } else if (patch.status === "failed" || patch.status === "cancelled") {
    Object.assign(job, { status: patch.status, error: String(patch.error || "").slice(0, 2000), finishedAt: now });
    await s.srem("running", id);
  }
  await save(job);
  return { job, cancel: !!job.cancelRequested && job.status === "running" };
}

export const videoPath = (job) => `videos/${job.user.replace(/[^A-Za-z0-9_]/g, "_")}/${job.id}.mp4`;
