/* KARA Play — guest remote (phones on the same Wi-Fi). Search songs, add to the party queue, see who's next. */
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmtDur = (s) => { if (!s) return ""; s = Math.round(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const api = {
    async get(p) { const r = await fetch(p); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`); return r.json(); },
    async post(p, b) { const r = await fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }); const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(typeof d.detail === "string" ? d.detail : (d.detail && d.detail.message) || `HTTP ${r.status}`); return d; },
  };
  let toastT = null;
  function toast(msg, err = false) { const t = $("#toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : ""); t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 3000); }

  // ---- who am I
  let name = localStorage.getItem("kara.remote.name") || "";
  const dlg = $("#nameDlg");
  function askName() { $("#nameInput").value = name; dlg.showModal(); }
  dlg.addEventListener("close", () => { const v = $("#nameInput").value.trim(); if (v) { name = v; localStorage.setItem("kara.remote.name", name); } drawWho(); });
  function drawWho() { $("#whoName").textContent = name || "ตั้งชื่อ"; }
  $("#whoBtn").onclick = askName;
  drawWho();
  if (!name) setTimeout(askName, 400);

  // ---- tabs
  document.querySelectorAll(".tab").forEach((b) => b.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".pane").forEach((p) => p.classList.toggle("active", p.id === "tab-" + b.dataset.tab));
  });

  // ---- party state (long-poll)
  let state = null, jobs = {};
  function drawState() {
    const s = state;
    const now = $("#nowBox");
    if (!s) { now.className = "now off"; now.innerHTML = `<div class="lbl">กำลังเชื่อมต่อ…</div>`; return; }
    if (!s.on) { now.className = "now off"; now.innerHTML = `<div class="lbl">ปาร์ตี้ยังไม่เปิด</div><div class="title">ขอให้เจ้าบ้านกดเปิดโหมดปาร์ตี้ในแอปก่อน</div>`; }
    else if (s.now) { now.className = "now"; now.innerHTML = `<div class="lbl">🎤 กำลังร้อง</div><div class="title">${esc(s.now.title)}</div><div class="by">${s.now.by ? "ขอโดย " + esc(s.now.by) : ""}</div>`; }
    else { now.className = "now"; now.innerHTML = `<div class="lbl">🎉 ปาร์ตี้เปิดแล้ว</div><div class="title">ยังไม่มีเพลงเล่น — ต่อคิวได้เลย</div>`; }
    $("#qCount").textContent = s.queue.length;
    const q = $("#queue");
    if (!s.queue.length) { q.innerHTML = `<p class="hint">คิวว่าง — ไปแท็บ “หาเพลง” แล้วต่อคิวเพลงแรกเลย</p>`; }
    else q.innerHTML = s.queue.map((it, i) => `<div class="qrow ${it.by === name ? "mine" : ""}">
        <div class="n">${i + 1}</div>
        <img src="${esc(it.thumbnail || `https://i.ytimg.com/vi/${it.video_id}/default.jpg`)}" alt="" />
        <div><div class="t">${esc(it.title)}</div><div class="by">${esc(it.by || "")} · ${fmtDur(it.duration)} ${jobStatus(it.video_id)}</div></div>
        ${it.by === name ? `<button class="rm" data-id="${it.id}" title="เอาออก">✕</button>` : "<span></span>"}
      </div>`).join("");
    q.querySelectorAll(".rm").forEach((b) => b.onclick = async () => { try { state = await api.post("/api/kara/party/remove", { id: b.dataset.id, by: name }); drawState(); toast("เอาออกจากคิวแล้ว"); } catch (e) { toast(e.message, true); } });
    drawResultsState();
  }
  function jobStatus(vid) {
    const j = jobs[vid]; if (!j) return "";
    if (j.status === "done") return `<span class="st ok">พร้อมร้อง</span>`;
    if (["queued", "downloading", "analyzing", "separating", "processing"].includes(j.status)) return `<span class="st busy">กำลังเตรียม</span>`;
    return "";
  }
  async function poll() {
    try {
      const since = state ? state.version : -1;
      const s = await api.get(`/api/kara/party/state?since=${since}`);
      state = s; drawState();
    } catch (_) { await new Promise((r) => setTimeout(r, 3000)); }
    poll();
  }
  async function refreshJobs() {
    try { const lib = await api.get("/api/kara/library"); jobs = {}; lib.items.forEach((b) => (jobs[b.video_id] = b)); drawState(); } catch (_) {}
    setTimeout(refreshJobs, 6000);
  }
  poll(); refreshJobs();

  // ---- lyrics follow the host's playback position
  let lyr = null, lyrVid = null, pos = { t: 0, playing: false, at: 0 }, lyrIdx = -2;
  async function loadLyricsFor(vid) {
    lyrVid = vid; lyr = null; lyrIdx = -2;
    try {
      const lk = await api.get(`/api/kara/lookup/${vid}`);
      if (!lk.job || lk.job.status !== "done") return;
      const d = await api.get(`/api/kara/lyrics/${lk.job.job_id}`);
      if (lyrVid === vid && d.lyrics && d.lyrics.lines && d.lyrics.lines.length) lyr = d.lyrics;
    } catch (_) {}
  }
  async function pollPos() {
    try {
      const p = await api.get("/api/kara/party/pos");
      pos = { t: p.t, playing: p.playing, at: performance.now() };
      if (p.video_id && p.video_id !== lyrVid) loadLyricsFor(p.video_id);
      if (!p.video_id) { lyr = null; lyrVid = null; }
    } catch (_) {}
    setTimeout(pollPos, 1000);
  }
  pollPos();
  setInterval(() => {
    const box = $("#lyricsBox");
    if (!lyr || !(state && state.on)) { box.hidden = true; return; }
    const t = pos.t + (pos.playing ? (performance.now() - pos.at) / 1000 : 0);
    const L = lyr.lines; let i = -1;
    for (let k = 0; k < L.length; k++) { if (L[k].t <= t) i = k; else break; }
    const visible = t >= L[0].t - 3 && t <= L[L.length - 1].t + 8;
    box.hidden = !visible;
    if (i === lyrIdx) return; lyrIdx = i;
    const txt = (k) => (k >= 0 && k < L.length ? L[k].text : "");
    $("#lyCur").textContent = i < 0 ? "♪ " + txt(0) : txt(i) || "♪";
    $("#lyNext").textContent = i < 0 ? txt(1) : txt(i + 1);
  }, 150);

  // ---- search
  let results = [];
  $("#sform").onsubmit = async (e) => {
    e.preventDefault();
    const q = $("#q").value.trim(); if (!q) return;
    $("#results").innerHTML = `<p class="hint">กำลังค้นหา…</p>`;
    try {
      const d = await api.get(`/api/kara/search?q=${encodeURIComponent(q)}`);
      results = d.results; const max = d.max_duration_sec || 1200;
      $("#results").innerHTML = results.length ? results.map((c) => `<div class="card" data-vid="${c.video_id}">
          <img src="${esc(c.thumbnail)}" alt="" />
          <div><div class="t">${esc(c.title)}</div><div class="s">${esc(c.channel)} · ${fmtDur(c.duration)}</div>
          <div class="acts">${!c.duration || c.duration > max ? `<span class="st">⏱ ยาวเกิน / Live</span>` : `<button class="add" data-vid="${c.video_id}">➕ ต่อคิว</button>`}<span class="stx"></span></div></div>
        </div>`).join("") : `<p class="hint">ไม่พบเพลง ลองคำอื่นดู</p>`;
      $("#results").querySelectorAll(".add").forEach((b) => b.onclick = () => addSong(results.find((c) => c.video_id === b.dataset.vid), b));
      drawResultsState();
    } catch (e) { $("#results").innerHTML = `<p class="hint">${esc(e.message)}</p>`; }
  };
  function drawResultsState() {
    if (!state) return;
    $("#results").querySelectorAll(".card").forEach((card) => {
      const vid = card.dataset.vid; const inQ = state.queue.some((q) => q.video_id === vid) || (state.now && state.now.video_id === vid);
      const b = card.querySelector(".add"); if (b) { b.classList.toggle("in", inQ); b.textContent = inQ ? "✓ อยู่ในคิวแล้ว" : "➕ ต่อคิว"; b.disabled = inQ; }
      card.querySelector(".stx").innerHTML = jobStatus(vid);
    });
  }
  async function addSong(c, btn) {
    if (!name) { askName(); return; }
    btn.disabled = true; btn.textContent = "กำลังต่อคิว…";
    try {
      state = await api.post("/api/kara/party/add", { video_id: c.video_id, title: c.title, thumbnail: c.thumbnail, duration: c.duration, channel: c.channel, by: name });
      drawState(); toast(`➕ ต่อคิว “${c.title.slice(0, 30)}” แล้ว (ลำดับที่ ${state.queue.length})`);
      if (navigator.vibrate) navigator.vibrate(30);
    } catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = "➕ ต่อคิว"; }
  }
})();
