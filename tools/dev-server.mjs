#!/usr/bin/env node
// Local stand-in for Vercel: serves web/, runs the real API handlers with the
// in-memory store, and fakes the blob store on /_blob. For trying the whole
// loop on one machine - never for production.
//
//   cd api && npm install && cd ..
//   node tools/dev-server.mjs            # prints test passcodes, serves :3000
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT || 3000);
const CODES = { alice: "test-alic-e000-0001", bob: "test-bobb-0000-0002" };
const BLOBS = fs.mkdtempSync(path.join(os.tmpdir(), "reel-blobs-"));
const sha = (c) => crypto.createHash("sha256").update(c.replace(/-/g, "")).digest("hex");
Object.assign(process.env, {
  PASSCODES: JSON.stringify(Object.fromEntries(Object.entries(CODES).map(([k, v]) => [k, sha(v)]))),
  SESSION_SECRET: process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex"),
  WORKER_TOKEN: process.env.WORKER_TOKEN || "dev-worker-token-dev-worker-token-0000",
  ALLOWED_ORIGINS: `http://localhost:${PORT}`,
  ADMINS: "alice",
  BLOB_FAKE: "1",
  BLOB_FAKE_BASE: `http://localhost:${PORT}/_blob`,
});

const handlers = {};
async function handler(route) {
  const file = path.join(ROOT, "api", "api", `${route}.js`);
  if (!fs.existsSync(file)) return null;
  handlers[route] ??= (await import(pathToFileURL(file))).default;
  return handlers[route];
}
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".mp4": "video/mp4" };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) {
    const h = await handler(url.pathname.slice(5));
    if (!h) { res.statusCode = 404; return res.end("{}"); }
    return h(req, res);
  }
  if (url.pathname.startsWith("/_blob/put/") && req.method === "PUT") {
    const dest = path.join(BLOBS, url.pathname.slice(11));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    req.pipe(fs.createWriteStream(dest)).on("finish", () => { res.statusCode = 200; res.end("{}"); });
    return;
  }
  const file = url.pathname.startsWith("/_blob/get/")
    ? path.join(BLOBS, url.pathname.slice(11))
    : path.join(ROOT, "web", url.pathname === "/" ? "index.html" : url.pathname);
  if (!file.startsWith(BLOBS) && !file.startsWith(path.join(ROOT, "web"))) { res.statusCode = 403; return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.statusCode = 404; return res.end("not found"); }
    res.setHeader("content-type", TYPES[path.extname(file)] || "application/octet-stream");
    res.end(data);
  });
}).listen(PORT, () => {
  console.log(`dev server on http://localhost:${PORT}  (blobs in ${BLOBS})`);
  console.log(`worker token: ${process.env.WORKER_TOKEN}`);
  for (const [k, v] of Object.entries(CODES)) console.log(`passcode ${k}: ${v}`);
});
