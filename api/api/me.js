import { LIMITS, PIPELINES } from "../lib/config.js";
import { requireUser, route } from "../lib/http.js";
import { workerStatus } from "../lib/jobs.js";

// GET -> who you are, what you can make, and whether the DGX is online.
export default route(["GET"], async ({ req }) => {
  const { user, admin } = requireUser(req);
  const worker = await workerStatus();
  const pipelines = Object.entries(PIPELINES).map(([id, p]) => ({
    id, ...p, available: !worker.online || worker.pipelines.includes(id),
  }));
  return {
    user, admin, pipelines,
    worker: { online: worker.online, busy: !!worker.busy, seenAt: worker.seenAt },
    limits: { active: LIMITS.activePerUser, daily: LIMITS.dailyPerUser, promptMax: LIMITS.promptMax },
  };
});
