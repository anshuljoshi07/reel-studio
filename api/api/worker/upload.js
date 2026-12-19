import { HttpError, requireWorker, route } from "../../lib/http.js";
import { getJob, videoPath } from "../../lib/jobs.js";
import { uploadUrl } from "../../lib/blob.js";

// POST {id} -> {pathname, url, method, headers}: one signed PUT for this job's video.
export default route(["POST"], async ({ req, body }) => {
  requireWorker(req);
  const job = await getJob(body.id);
  if (!job || job.status !== "running") throw new HttpError(409, "job is not running");
  const pathname = videoPath(job);
  return { pathname, ...(await uploadUrl(pathname)) };
});
