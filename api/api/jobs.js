import { HttpError, requireUser, route } from "../lib/http.js";
import { cancelJob, createJob, getJob, listJobs, present, sweep } from "../lib/jobs.js";

// GET            -> your jobs (admins: ?all=1 for everyone's)
// GET ?id=       -> one job
// POST {pipeline, prompt, options} -> queue a job
// DELETE ?id=    -> cancel a queued or running job
export default route(["GET", "POST", "DELETE"], async ({ req, body, query }) => {
  const me = requireUser(req);
  if (req.method === "POST") return { job: await present(await createJob(me.user, body)) };

  if (query.id) {
    const job = await getJob(query.id);
    if (!job || (job.user !== me.user && !me.admin)) throw new HttpError(404, "no such job");
    if (req.method === "DELETE") return { job: await present(await cancelJob(job)) };
    return { job: await present(job) };
  }
  if (req.method === "DELETE") throw new HttpError(400, "which job? pass ?id=");
  await sweep();
  const jobs = await listJobs(me.user, me.admin && query.all === "1");
  return { jobs: await Promise.all(jobs.map((j) => present(j))) };
});
