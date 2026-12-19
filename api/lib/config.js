// What the studio can make, and the limits that keep one person from
// filling the DGX queue. The worker decides which pipelines are actually
// available (it reports them on every poll); this list is what the page shows.

export const PIPELINES = {
  chalktalk_viral: {
    label: "ChalkTalk viral reel",
    detail: "20-35 s drawn reel, held to viral standards v1+v2 and the continuity gates",
    options: { lang: ["en", "hi"] },
    eta: "15-30 min",
  },
  chalktalk_standard: {
    label: "ChalkTalk explainer",
    detail: "2-2.5 min drawn explainer",
    options: { lang: ["en", "hi"] },
    eta: "30-60 min",
  },
  dgx_rich_reel: {
    label: "Image-generated reel",
    detail: "Full-frame generated storyboard shots on the DGX (rich-shot integration)",
    options: { lang: ["en", "hi"] },
    eta: "30-90 min",
  },
  motion_clip: {
    label: "Generated video clip",
    detail: "A short text-to-video clip from the Noone-labs motion pipeline",
    options: {},
    eta: "20-60 min",
  },
};

const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);

export const LIMITS = {
  promptMax: 2000,
  // queued + running jobs one person may have at once
  activePerUser: int(process.env.MAX_ACTIVE_PER_USER, 2),
  // jobs one person may submit per UTC day
  dailyPerUser: int(process.env.DAILY_LIMIT_PER_USER, 10),
  // a running job whose worker has not checked in for this long is failed
  leaseMs: int(process.env.LEASE_MINUTES, 20) * 60_000,
  // a worker that has not polled for this long is shown as offline
  workerOfflineMs: 3 * 60_000,
  sessionMs: int(process.env.SESSION_HOURS, 12) * 3_600_000,
  loginAttempts: 10, // per IP per 15 minutes
  videoMaxBytes: int(process.env.VIDEO_MAX_MB, 2000) * 1_048_576,
  videoLinkMs: 60 * 60_000, // signed video links last an hour
  historyPerUser: 50,
};
