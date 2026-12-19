// Request plumbing shared by every route: CORS for the GitHub Pages origin,
// JSON in and out, the per-person passcode session and the worker token.

import crypto from "node:crypto";
import { LIMITS } from "./config.js";

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function allowedOrigins() {
  return (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

function cors(req, res) {
  const origin = (req.headers.origin || "").replace(/\/$/, "");
  if (origin && allowedOrigins().includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Max-Age", "600");
  }
}

export function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return req.body ? JSON.parse(req.body) : {};
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new HttpError(413, "request too large");
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

/** Wrap a handler: CORS, OPTIONS, method check, JSON body, error mapping. */
export function route(methods, fn) {
  return async (req, res) => {
    cors(req, res);
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      return res.end();
    }
    if (!methods.includes(req.method)) return send(res, 405, { error: "method not allowed" });
    try {
      let body = {};
      if (req.method === "POST") {
        try {
          body = await readJson(req);
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, "body must be JSON");
        }
      }
      const url = new URL(req.url, "http://x");
      const out = await fn({ req, res, body, query: Object.fromEntries(url.searchParams) });
      if (!res.writableEnded) send(res, 200, out ?? { ok: true });
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      console.error(e);
      return send(res, 500, { error: "server error" });
    }
  };
}

// ---------------------------------------------------------------- secrets --

const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function secret() {
  const s = process.env.SESSION_SECRET || "";
  if (s.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
  return s;
}

/** {name: sha256(passcode)} from the PASSCODES environment variable. */
export function passcodes() {
  try {
    const m = JSON.parse(process.env.PASSCODES || "{}");
    return m && typeof m === "object" ? m : {};
  } catch {
    throw new Error("PASSCODES must be a JSON object of {name: sha256 hex}");
  }
}

export function admins() {
  return new Set((process.env.ADMINS || "").split(",").map((s) => s.trim()).filter(Boolean));
}

/** The person a passcode belongs to, or null. Every entry is compared. */
export function whoseCode(code) {
  // case, spaces and dashes do not matter: "ABCD-efgh" == "abcdefgh"
  const h = sha256(String(code || "").toLowerCase().replace(/[^a-z0-9]/g, ""));
  let who = null;
  for (const [name, hash] of Object.entries(passcodes())) {
    if (safeEqual(h, String(hash).toLowerCase())) who = name;
  }
  return who;
}

const b64 = (s) => Buffer.from(s).toString("base64url");
const sign = (s) => crypto.createHmac("sha256", secret()).update(s).digest("base64url");

export function issueSession(user, now = Date.now()) {
  const body = b64(JSON.stringify({ u: user, exp: now + LIMITS.sessionMs }));
  return `${body}.${sign(body)}`;
}

/** The signed-in person. A removed passcode ends that person's sessions. */
export function requireUser(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
  if (!m) throw new HttpError(401, "sign in with your passcode");
  const [body, sig] = m[1].split(".");
  if (!body || !sig || !safeEqual(sign(body), sig)) throw new HttpError(401, "session is not valid");
  let p;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString());
  } catch {
    throw new HttpError(401, "session is not valid");
  }
  if (!p.exp || p.exp < Date.now()) throw new HttpError(401, "session expired - sign in again");
  if (!(p.u in passcodes())) throw new HttpError(401, "this passcode was revoked");
  return { user: p.u, admin: admins().has(p.u) };
}

export function requireWorker(req) {
  const want = process.env.WORKER_TOKEN || "";
  if (want.length < 32) throw new Error("WORKER_TOKEN must be at least 32 characters");
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
  if (!m || !safeEqual(m[1], want)) throw new HttpError(401, "worker token required");
}

export function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?")
    .split(",")[0]
    .trim();
}
