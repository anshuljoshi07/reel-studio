import { requireWorker, route } from "../../lib/http.js";
import { claim } from "../../lib/jobs.js";

// POST {worker, pipelines: [...], busy} -> {job} or {job: null}. Also the heartbeat.
export default route(["POST"], async ({ req, body }) => {
  requireWorker(req);
  return { job: await claim(body) };
});
