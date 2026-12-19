// Reel Studio front end. Plain JS, no build step. Everything the server sends
// is put on the page with textContent, never as HTML.
(() => {
  const API = String(window.REEL_STUDIO_API || "").replace(/\/$/, "");
  const $ = (id) => document.getElementById(id);
  const KEY = "reelstudio.token";
  let me = null;
  let timer = null;

  async function api(path, opts = {}) {
    const token = sessionStorage.getItem(KEY);
    const r = await fetch(API + path, {
      method: opts.method || "GET",
      headers: {
        ...(opts.body ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    let data = {};
    try { data = await r.json(); } catch { /* empty */ }
    if (r.status === 401 && path !== "/api/login") {
      signOut(data.error);
      throw new Error(data.error || "signed out");
    }
    if (!r.ok) throw new Error(data.error || `request failed (${r.status})`);
    return data;
  }

  function show(view) {
    $("login").hidden = view !== "login";
    $("studio").hidden = view !== "studio";
    $("status").hidden = view !== "studio";
  }

  function signOut(message) {
    sessionStorage.removeItem(KEY);
    clearInterval(timer);
    me = null;
    show("login");
    $("login-error").textContent = message && message !== "sign in with your passcode" ? message : "";
    $("code").focus();
  }

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("login-error").textContent = "";
    try {
      const r = await api("/api/login", { method: "POST", body: { code: $("code").value } });
      sessionStorage.setItem(KEY, r.token);
      $("code").value = "";
      await start();
    } catch (err) {
      $("login-error").textContent = err.message;
    }
  });
  $("signout").addEventListener("click", () => signOut());

  function renderPipelines() {
    const box = $("pipelines");
    box.querySelectorAll(".choice").forEach((n) => n.remove());
    let first = true;
    for (const p of me.pipelines) {
      const label = document.createElement("label");
      label.className = "choice" + (p.available ? "" : " off");
      const input = document.createElement("input");
      Object.assign(input, { type: "radio", name: "pipeline", value: p.id, disabled: !p.available });
      if (p.available && first) { input.checked = true; first = false; }
      input.addEventListener("change", syncOptions);
      const text = document.createElement("span");
      const b = document.createElement("strong");
      b.textContent = p.label;
      const d = document.createElement("span");
      d.className = "muted small";
      d.textContent = `${p.detail} · ${p.available ? `about ${p.eta}` : "not set up on the DGX"}`;
      text.append(b, document.createElement("br"), d);
      label.append(input, text);
      box.append(label);
    }
    syncOptions();
  }

  function chosen() {
    const r = document.querySelector('input[name="pipeline"]:checked');
    return r && me.pipelines.find((p) => p.id === r.value);
  }

  function syncOptions() {
    const p = chosen();
    $("lang-row").hidden = !(p && p.options.lang);
    $("submit").disabled = !p;
  }

  function renderStatus() {
    const w = me.worker;
    $("worker-dot").className = "dot " + (w.online ? (w.busy ? "busy" : "on") : "off");
    $("worker-text").textContent = w.online
      ? (w.busy ? "DGX busy" : "DGX ready")
      : "DGX offline - jobs wait in the queue";
    $("who").textContent = me.user + (me.admin ? " (admin)" : "");
    $("all-wrap").hidden = !me.admin;
    $("limits").textContent =
      `Up to ${me.limits.active} videos waiting at once and ${me.limits.daily} a day. ` +
      "Finished videos stay for 30 days.";
  }

  const STATUS = { queued: "Waiting", running: "Generating", done: "Ready",
                   failed: "Failed", cancelled: "Cancelled" };
  const fmt = (t) => new Date(t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

  function renderJobs(jobs) {
    const list = $("jobs");
    $("empty").hidden = jobs.length > 0;
    const keep = new Set(jobs.map((j) => j.id));
    for (const li of [...list.children]) if (!keep.has(li.dataset.id)) li.remove();
    jobs.forEach((j, i) => {
      let li = list.querySelector(`[data-id="${j.id}"]`);
      if (!li) {
        li = $("job-tpl").content.firstElementChild.cloneNode(true);
        li.dataset.id = j.id;
        li.querySelector(".cancel").addEventListener("click", () => cancel(j.id));
      }
      if (list.children[i] !== li) list.insertBefore(li, list.children[i] || null);
      const p = me.pipelines.find((x) => x.id === j.pipeline);
      li.querySelector(".pill").textContent = STATUS[j.status] || j.status;
      li.querySelector(".pill").className = `pill ${j.status}`;
      li.querySelector(".meta").textContent = [
        p ? p.label : j.pipeline, j.options?.lang?.toUpperCase(),
        me.admin && j.user !== me.user ? j.user : null, fmt(j.createdAt),
      ].filter(Boolean).join(" · ");
      li.querySelector(".prompt").textContent = j.prompt;
      li.querySelector(".progress").textContent =
        j.status === "queued" ? `Position ${j.position || "?"} in the queue`
        : j.status === "failed" ? (j.error || "failed")
        : j.status === "running" ? j.progress : "";
      const v = li.querySelector("video");
      const a = li.querySelector(".download");
      if (j.status === "done" && j.videoUrl) {
        // signed links expire after an hour; only swap when the old one is near expiry
        if (!v.src || Date.now() - (Number(v.dataset.at) || 0) > 45 * 60_000) {
          v.src = j.videoUrl;
          a.href = j.videoUrl;
          v.dataset.at = String(Date.now());
        }
        v.hidden = a.hidden = false;
      } else {
        v.hidden = a.hidden = true;
      }
      li.querySelector(".cancel").hidden = !["queued", "running"].includes(j.status) || !!j.cancelRequested;
      const log = li.querySelector(".log");
      log.hidden = !j.log;
      log.querySelector("pre").textContent = j.log || "";
    });
  }

  async function refresh() {
    try {
      me = await api("/api/me");
      renderStatus();
      const all = me.admin && $("all").checked ? "?all=1" : "";
      renderJobs((await api("/api/jobs" + all)).jobs);
    } catch (err) {
      if (me) $("job-error").textContent = err.message;
    }
  }

  async function cancel(id) {
    if (!confirm("Cancel this video?")) return;
    try {
      await api(`/api/jobs?id=${id}`, { method: "DELETE" });
      await refresh();
    } catch (err) {
      $("job-error").textContent = err.message;
    }
  }

  $("prompt").addEventListener("input", () => {
    const n = $("prompt").value.length;
    $("count").textContent = me ? `${n} / ${me.limits.promptMax}` : "";
  });
  $("all").addEventListener("change", refresh);

  $("job-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const p = chosen();
    if (!p) return;
    $("job-error").textContent = "";
    $("submit").disabled = true;
    try {
      await api("/api/jobs", { method: "POST", body: {
        pipeline: p.id, prompt: $("prompt").value,
        options: p.options.lang ? { lang: $("lang").value } : {},
      } });
      $("prompt").value = "";
      $("count").textContent = "";
      await refresh();
    } catch (err) {
      $("job-error").textContent = err.message;
    } finally {
      $("submit").disabled = false;
    }
  });

  async function start() {
    try {
      me = await api("/api/me");
    } catch {
      return;
    }
    show("studio");
    renderStatus();
    renderPipelines();
    await refresh();
    clearInterval(timer);
    timer = setInterval(() => { if (!document.hidden) refresh(); }, 10_000);
  }

  if (sessionStorage.getItem(KEY)) start(); else show("login");
})();
