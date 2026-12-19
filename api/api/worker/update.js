import { HttpError, requireWorker, route } from "../../lib/http.js";
import { update } from "../../lib/jobs.js";

// POST {id, progress?, log?, status?: done|failed|cancelled, video?, error?}
// -> {cancel}: true tells the worker to stop the job.
export default route(["POST"], async ({ req, body }) => {
  requireWorker(req);
  if (!body.id) throw new HttpError(400, "id required");
  const { job, cancel } = await update(body.id, body);
  return { status: job.status, cancel };
});
