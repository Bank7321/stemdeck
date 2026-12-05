/* KARA Play — YouTube-like karaoke UI on top of the StemDeck backend.
 * Vanilla JS, no build step. Hash router: #/ · #/search?q= · #/watch/<id> · #/library · #/queue
 *
 * Audio engine has two paths:
 *   plain  — pitch 0 / tempo 1: two AudioBufferSourceNodes (vocals, music) with gains. Lossless.
 *   shift  — any pitch/tempo change: vocals+music pre-mixed at the current levels into ONE buffer,
 *            run through SoundTouch (vendor/soundtouch.js, LGPL, dynamically imported). One
 *            shifter, not two, so the tracks can never drift apart inside the stretcher.
 * Mic: getUserMedia → gain → dry + delay-feedback echo + synthetic reverb → master.
 * Queue: localStorage; songs are pre-processed when added; auto-advance on end.
 */
(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const view = $("#view");
  const tplCard = $("#tplCard");

  /* ------------------------------------------------------------------ api */
  const api = {
    async get(path) {
      const r = await fetch(path);
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`);
      return r.json();
    },
    async post(path, body) {
      const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!r.ok) {
        const d = (await r.json().catch(() => ({}))).detail;
        const err = new Error(typeof d === "string" ? d : (d && d.message) || `HTTP ${r.status}`);
        err.status = r.status; err.detail = d;
        throw err;
      }
      return r.json();
    },
  };

  /* ---------------------------------------------------------------- utils */
  const fmtDur = (s) => {
    if (s == null || isNaN(s)) return "";
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? `${h}:${String(m).padStart(2, "0")}` : m) + ":" + String(sec).padStart(2, "0");
  };
  const fmtViews = (v) => {
    if (v == null) return "";
    if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M ครั้ง`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(0)}K ครั้ง`;
    return `${v} ครั้ง`;
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

  const STAGE_TH = [
    [/^queued/i, "รอคิว"],
    [/^download(ing)? complete/i, "โหลดเพลงเสร็จแล้ว"],
    [/^downloading\s*(\d+)%/i, (m) => `กำลังโหลดเพลง ${m[1]}%`],
    [/^processing|^preparing/i, "กำลังเตรียมเพลง"],
    [/^analy/i, "กำลังวิเคราะห์เพลง"],
    [/^separating\s*(\d+)%/i, (m) => `กำลังแยกเสียงร้อง ${m[1]}%`],
    [/^separating/i, "กำลังแยกเสียงร้อง"],
    [/^mixing/i, "กำลังผสมเสียงดนตรี"],
    [/^gpu failed/i, "การ์ดจอมีปัญหา กำลังใช้ CPU แทน (ช้าลง)"],
    [/^done/i, "พร้อมร้องแล้ว"],
    [/^cancel/i, "ยกเลิกแล้ว"],
    [/^error/i, "เกิดข้อผิดพลาด"],
  ];
  const stageTh = (s) => {
    for (const [re, out] of STAGE_TH) {
      const m = re.exec(s || "");
      if (m) return typeof out === "function" ? out(m) : out;
    }
    return s || "";
  };
  const ACTIVE = new Set(["queued", "downloading", "analyzing", "separating", "processing"]);

  function toast(msg, kind = "", onClick) {
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.innerHTML = msg;
    el.onclick = () => { el.remove(); onClick && onClick(); };
    $("#toasts").appendChild(el);
    setTimeout(() => el.remove(), 7000);
  }

  /* ------------------------------------------------------ job watcher */
  const jobs = {
    byVideo: new Map(),
    streams: new Map(),
    listeners: new Set(),
    set(brief) {
      if (!brief || !brief.video_id) return;
      this.byVideo.set(brief.video_id, brief);
      if (ACTIVE.has(brief.status)) this.watch(brief);
      this.listeners.forEach((fn) => fn(brief));
      updateLibBadge();
      decorateCards();
    },
    get(vid) { return this.byVideo.get(vid); },
    watch(brief) {
      if (this.streams.has(brief.job_id)) return;
      const es = new EventSource(`/api/jobs/${brief.job_id}/events`);
      this.streams.set(brief.job_id, es);
      es.onmessage = (ev) => {
        const st = JSON.parse(ev.data);
        brief = {
          ...brief, status: st.status, progress: st.progress, stage: st.stage,
          title: st.title || brief.title, thumbnail: st.thumbnail || brief.thumbnail,
          duration: st.duration || brief.duration, bpm: st.bpm, key: st.key, scale: st.scale,
          error: st.error, error_detail: st.error_detail,
          vocals_url: st.status === "done" ? `/api/jobs/${brief.job_id}/stems/vocals.wav` : null,
          music_url: st.status === "done" ? `/api/jobs/${brief.job_id}/stems/original.wav` : null,
        };
        this.byVideo.set(brief.video_id, brief);
        this.listeners.forEach((fn) => fn(brief));
        if (!ACTIVE.has(st.status)) {
          es.close(); this.streams.delete(brief.job_id);
          updateLibBadge(); decorateCards();
          document.dispatchEvent(new CustomEvent("kara:queue"));
          if (st.status === "done") {
            if (!location.hash.includes(brief.video_id)) {
              // Tapping "ready to sing" means sing it, so arm autoplay like every
              // other play entry point -- otherwise it opens and sits at 0:00.
              toast(`🎤 <b>${esc(brief.title || "เพลง")}</b><br>พร้อมร้องแล้ว — กดเพื่อเปิด`, "ok", () => { autoplayNext = true; location.hash = `#/watch/${brief.video_id}`; });
            }
          } else if (st.status === "error") {
            toast(`เตรียมเพลงไม่สำเร็จ: ${esc(brief.title || "")}<br><small>${esc(st.error_detail || st.error || "")}</small>`, "err");
          }
        }
      };
      es.onerror = () => { es.close(); this.streams.delete(brief.job_id); };
    },
    on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
    async loadLibrary() {
      const { items } = await api.get("/api/kara/library");
      items.forEach((b) => this.set(b));
      return items;
    },
    async prepare(card) {
      let res;
      try {
        res = await api.post("/api/kara/prepare", { video_id: card.video_id, title: card.title, thumbnail: card.thumbnail, duration: card.duration || null });
      } catch (e) {
        if (e.status === 402) { licenseState = e.detail && e.detail.license || licenseState; drawLicNav(); licenseProblemToast(e.detail); }
        throw e;
      }
      this.set(res.job);
      refreshLicense();  // trial counter may have moved
      return res.job;
    },
  };

  function updateLibBadge() {
    const n = [...jobs.byVideo.values()].filter((b) => b.status === "done").length;
    const active = [...jobs.byVideo.values()].filter((b) => ACTIVE.has(b.status)).length;
    const el = $("#libBadge");
    el.hidden = !(n || active);
    el.textContent = active ? `${n} · ⏳${active}` : n;
  }

  /* ------------------------------------------------------------- queue */
  const queue = {
    items: [],
    autoNext: true,
    load() {
      try { this.items = JSON.parse(localStorage.getItem("kara.queue") || "[]"); } catch (_) { this.items = []; }
      this.autoNext = localStorage.getItem("kara.autoNext") !== "0";
    },
    save() {
      localStorage.setItem("kara.queue", JSON.stringify(this.items));
      localStorage.setItem("kara.autoNext", this.autoNext ? "1" : "0");
      updateQueueBadge(); decorateCards();
      document.dispatchEvent(new CustomEvent("kara:queue"));
    },
    has(vid) { return this.items.some((c) => c.video_id === vid); },
    add(card) {
      if (this.has(card.video_id)) return false;
      if (card.duration && card.duration > maxDuration) { toast(`⏱ คลิปนี้ยาว ${fmtDur(card.duration)} เกินกำหนด ${Math.round(maxDuration / 60)} นาที เพิ่มเข้าคิวไม่ได้`, "err"); return false; }
      if (party.on && !party.mirroring) {
        api.post("/api/kara/party/add", { video_id: card.video_id, title: card.title, thumbnail: card.thumbnail, duration: card.duration, channel: card.channel || "", by: party.state.host_name })
          .then((s) => party.apply(s)).catch((e) => toast(`ต่อคิวไม่ได้: ${esc(e.message)}`, "err"));
        return true;
      }
      this.items.push({ video_id: card.video_id, title: card.title, thumbnail: card.thumbnail, duration: card.duration, channel: card.channel || "" });
      this.save();
      // Pre-process so it's ready by the time it comes up.
      const b = jobs.get(card.video_id);
      if (!b || b.status === "error") jobs.prepare(card).catch((e) => toast(`เตรียมเพลงในคิวไม่ได้: ${esc(e.message)}`, "err"));
      return true;
    },
    _pid(vid) { const it = this.items.find((c) => c.video_id === vid); return it && it.pid; },
    remove(vid) {
      if (party.on && !party.mirroring) { const id = this._pid(vid); if (id) api.post("/api/kara/party/remove", { id }).then((s) => party.apply(s)).catch(() => {}); return; }
      this.items = this.items.filter((c) => c.video_id !== vid); this.save();
    },
    move(vid, dir) {
      if (party.on && !party.mirroring) { const id = this._pid(vid); if (id) api.post("/api/kara/party/move", { id, dir }).then((s) => party.apply(s)).catch(() => {}); return; }
      const i = this.items.findIndex((c) => c.video_id === vid); const j = i + dir;
      if (i < 0 || j < 0 || j >= this.items.length) return;
      [this.items[i], this.items[j]] = [this.items[j], this.items[i]]; this.save();
    },
    /** Drop a song at an arbitrary position (drag to reorder). */
    moveTo(vid, index) {
      const from = this.items.findIndex((c) => c.video_id === vid);
      if (from < 0) return;
      const to = clamp(index, 0, this.items.length - 1);
      if (to === from) return;
      if (party.on && !party.mirroring) { const id = this._pid(vid); if (id) api.post("/api/kara/party/move", { id, to }).then((s) => party.apply(s)).catch(() => {}); return; }
      this.items.splice(to, 0, this.items.splice(from, 1)[0]);
      this.save();
    },
    clear() { if (party.on && !party.mirroring) { api.post("/api/kara/party/clear", {}).then((s) => party.apply(s)).catch(() => {}); return; } this.items = []; this.save(); },
    /** Pop the next song (skipping `exceptVid`), or null. */
    shift(exceptVid) {
      const i = this.items.findIndex((c) => c.video_id !== exceptVid);
      if (i < 0) return null;
      const [c] = this.items.splice(i, 1);
      // The song now playing is no longer "waiting" either.
      this.items = this.items.filter((x) => x.video_id !== exceptVid);
      this.save(); return c;
    },
  };
  /* ---------------------------------------------------------- playlists */
  const playlists = {
    items: [], // [{id, name, songs: [video_id]}]
    load() { try { this.items = JSON.parse(localStorage.getItem("kara.playlists") || "[]"); } catch (_) { this.items = []; } },
    save() { localStorage.setItem("kara.playlists", JSON.stringify(this.items)); document.dispatchEvent(new CustomEvent("kara:playlists")); },
    create(name) { const p = { id: Date.now().toString(36), name: name.trim(), songs: [] }; this.items.push(p); this.save(); return p; },
    rename(id, name) { const p = this.get(id); if (p) { p.name = name.trim(); this.save(); } },
    remove(id) { this.items = this.items.filter((p) => p.id !== id); this.save(); },
    get(id) { return this.items.find((p) => p.id === id); },
    addSong(id, vid) { const p = this.get(id); if (p && !p.songs.includes(vid)) { p.songs.push(vid); this.save(); return true; } return false; },
    removeSong(id, vid) { const p = this.get(id); if (p) { p.songs = p.songs.filter((v) => v !== vid); this.save(); } },
    forgetSong(vid) { let changed = false; this.items.forEach((p) => { if (p.songs.includes(vid)) { p.songs = p.songs.filter((v) => v !== vid); changed = true; } }); if (changed) this.save(); },
  };
  /** Drop one song everywhere it's referenced. No confirm and no redraw: the
      caller owns both, so a bulk delete asks once and refreshes once. */
  async function purgeSong(b) {
    try { await fetch(`/api/jobs/${b.job_id}`, { method: "DELETE" }); } catch (_) {}
    jobs.byVideo.delete(b.video_id); playlists.forgetSong(b.video_id); queue.remove(b.video_id);
  }
  function afterLibraryChange() {
    updateLibBadge(); decorateCards(); document.dispatchEvent(new CustomEvent("kara:library"));
  }
  async function deleteFromLibrary(b) {
    if (!confirm(`ลบ “${b.title || "เพลงนี้"}” ออกจากคลัง?\nไฟล์เสียงที่แยกไว้จะถูกลบ ถ้าอยากร้องอีกต้องเตรียมใหม่`)) return false;
    await purgeSong(b);
    afterLibraryChange();
    toast("🗑 ลบออกจากคลังแล้ว");
    return true;
  }
  /** Tick-and-delete: one confirmation for the whole batch. */
  async function deleteManyFromLibrary(items) {
    if (!items.length) return false;
    if (!confirm(`ลบ ${items.length} เพลงออกจากคลัง?\nไฟล์เสียงที่แยกไว้จะถูกลบ ถ้าอยากร้องอีกต้องเตรียมใหม่`)) return false;
    for (const b of items) await purgeSong(b);
    afterLibraryChange();
    toast(`🗑 ลบ ${items.length} เพลงออกจากคลังแล้ว`);
    return true;
  }
  const libraryDone = () => [...jobs.byVideo.values()].filter((b) => b.status === "done").sort((a, b) => b.created_at - a.created_at);

  /** One library song as a compact row: thumb · title · actions. */
  function libRow(b, opts = {}) {
    const el = document.createElement("div"); el.className = "librow"; el.dataset.vid = b.video_id;
    const inQ = queue.has(b.video_id);
    if (opts.selectable) el.classList.add("pickable");
    if (opts.selected) el.classList.add("picked");
    el.innerHTML = `
      ${opts.selectable ? `<input type="checkbox" class="pick" ${opts.selected ? "checked" : ""} aria-label="เลือกเพลงนี้" />` : ""}
      <img src="${esc(b.thumbnail || `https://i.ytimg.com/vi/${b.video_id}/default.jpg`)}" alt="" />
      <div class="lt"><div class="title">${esc(b.title || "")}</div><div class="sub">${fmtDur(b.duration)}${opts.sub ? " · " + opts.sub : ""}</div></div>
      <div class="acts">
        <button class="act" data-act="play" title="เล่นเลย">▶</button>
        <button class="act ${inQ ? "done" : ""}" data-act="queue" title="${inQ ? "อยู่ในคิวแล้ว (กดเพื่อเอาออก)" : "เพิ่มเข้าคิว"}">${inQ ? "✓" : "➕"}</button>
        ${opts.playlistId ? `<button class="act" data-act="unlist" title="เอาออกจากเพลย์ลิสต์">－</button>` : `<button class="act" data-act="addlist" title="เพิ่มลงเพลย์ลิสต์">📂</button>`}
        ${opts.allowDelete ? `<button class="act danger" data-act="del" title="ลบออกจากคลัง">🗑</button>` : ""}
      </div>`;
    el.querySelector("img").onclick = () => { autoplayNext = true; location.hash = `#/watch/${b.video_id}`; };
    el.querySelector(".title").onclick = () => { autoplayNext = true; location.hash = `#/watch/${b.video_id}`; };
    const pick = el.querySelector(".pick");
    if (pick) pick.onclick = (e) => { e.stopPropagation(); el.classList.toggle("picked", pick.checked); opts.onPick(b.video_id, pick.checked); };
    el.querySelectorAll("button").forEach((btn) => btn.onclick = async (e) => {
      e.preventDefault(); e.stopPropagation();
      const act = btn.dataset.act;
      if (act === "play") { autoplayNext = true; location.hash = `#/watch/${b.video_id}`; }
      else if (act === "queue") { if (queue.has(b.video_id)) { queue.remove(b.video_id); toast("เอาออกจากคิวแล้ว"); } else if (queue.add(briefToCard(b))) toast(`➕ เพิ่ม <b>${esc(b.title)}</b> เข้าคิวแล้ว`, "ok"); }
      else if (act === "unlist") { playlists.removeSong(opts.playlistId, b.video_id); toast("เอาออกจากเพลย์ลิสต์แล้ว"); }
      else if (act === "addlist") pickPlaylistFor(b, btn);
      else if (act === "del") await deleteFromLibrary(b);
    });
    return el;
  }
  function pickPlaylistFor(b, anchor) {
    document.querySelectorAll(".plmenu").forEach((m) => m.remove());
    const m = document.createElement("div"); m.className = "plmenu";
    m.innerHTML = (playlists.items.map((p) => `<button data-id="${p.id}">${p.songs.includes(b.video_id) ? "✓ " : ""}${esc(p.name)}</button>`).join("")) + `<button data-id="__new">＋ สร้างเพลย์ลิสต์ใหม่…</button>`;
    anchor.parentElement.appendChild(m);
    m.querySelectorAll("button").forEach((x) => x.onclick = (e) => {
      e.stopPropagation();
      let id = x.dataset.id;
      if (id === "__new") { const name = prompt("ชื่อเพลย์ลิสต์ใหม่"); if (!name || !name.trim()) { m.remove(); return; } id = playlists.create(name).id; }
      if (playlists.addSong(id, b.video_id)) toast(`📂 เพิ่มลง “${esc(playlists.get(id).name)}” แล้ว`, "ok"); else toast("อยู่ในเพลย์ลิสต์นี้แล้ว");
      m.remove();
    });
    setTimeout(() => document.addEventListener("click", () => m.remove(), { once: true }), 0);
  }

  /* ------------------------------------------------------------- party */
  const party = {
    on: false, state: null, polling: false, mirroring: false,
    async refresh() { try { this.apply(await api.get("/api/kara/party/state")); } catch (_) {} return this.state; },
    apply(s) {
      this.state = s; this.on = !!s.on;
      if (this.on) {
        this.mirroring = true;
        queue.items = s.queue.map((q) => ({ video_id: q.video_id, title: q.title, thumbnail: q.thumbnail, duration: q.duration, channel: q.channel || "", by: q.by, pid: q.id }));
        queue.save();
        this.mirroring = false;
      }
      const nav = $("#partyNav"); if (nav) { nav.textContent = this.on ? `🎉 ปาร์ตี้ · ${s.queue.length}` : "🎉 ปาร์ตี้"; nav.classList.toggle("warn", this.on); }
      document.dispatchEvent(new CustomEvent("kara:party"));
    },
    async startPolling() {
      if (this.polling) return; this.polling = true;
      while (this.polling) {
        try { const since = this.state ? this.state.version : -1; this.apply(await api.get(`/api/kara/party/state?since=${since}`)); }
        catch (_) { await new Promise((r) => setTimeout(r, 3000)); }
      }
    },
    async setOn(on, hostName) { this.apply(await api.post("/api/kara/party/on", { on, host_name: hostName || undefined })); },
    async now(video_id, title) { if (this.on) { try { this.apply(await api.post("/api/kara/party/now", { video_id, title })); } catch (_) {} } },
  };

  function updateQueueBadge() {
    const el = $("#queueBadge"); el.hidden = !queue.items.length; el.textContent = queue.items.length;
  }

  /* ------------------------------------------------------------- cards */
  function makeCard(c, small = false) {
    const el = tplCard.content.firstElementChild.cloneNode(true);
    if (small) el.classList.add("small");
    el.href = `#/watch/${c.video_id}`;
    el.dataset.vid = c.video_id;
    $("img", el).src = c.thumbnail || `https://i.ytimg.com/vi/${c.video_id}/hqdefault.jpg`;
    $(".dur", el).textContent = fmtDur(c.duration);
    if (c.duration && c.duration > maxDuration) { const d = $(".dur", el); d.textContent = "⏱ ยาวเกิน " + fmtDur(c.duration); d.style.background = "rgba(180,0,0,.85)"; }
    $(".title", el).textContent = c.title;
    $(".sub", el).textContent = [c.channel, fmtViews(c.views)].filter(Boolean).join(" · ");
    if (c.job) jobs.byVideo.has(c.video_id) || jobs.set(c.job);
    if (small) {
      const act = document.createElement("div"); act.className = "actions";
      const tooLong = !c.duration || c.duration > maxDuration;
      act.innerHTML = tooLong
        ? `<button type="button" class="act" disabled title="คลิปยาวเกินกำหนดหรือเป็น Live — เลือกคลิปเพลงเดี่ยว">⏱ ${c.duration ? "ยาวเกิน" : "Live / ไม่ทราบความยาว"}</button>`
        : `<button type="button" class="act prep">🎤 เตรียมไว้</button><button type="button" class="act q">➕ เข้าคิว</button>`;
      $(".meta", el).appendChild(act);
      if (tooLong) { $(".qadd", el).hidden = true; decorateCard(el); return el; }
      $(".act.prep", act).onclick = async (e) => {
        e.preventDefault(); e.stopPropagation();
        const b = jobs.get(c.video_id);
        if (b && b.status === "done") { toast("เพลงนี้พร้อมร้องอยู่แล้ว"); return; }
        if (b && ACTIVE.has(b.status)) { toast("กำลังเตรียมอยู่แล้ว"); return; }
        try { await jobs.prepare(c); toast(`🎤 กำลังเตรียม <b>${esc(c.title)}</b> เสร็จแล้วจะแจ้งเตือน`, "ok"); } catch (err) { toast(`เริ่มไม่ได้: ${esc(err.message)}`, "err"); }
      };
      $(".act.q", act).onclick = (e) => { e.preventDefault(); e.stopPropagation(); $(".qadd", el).click(); };
    }
    $(".qadd", el).onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      if (queue.has(c.video_id)) { queue.remove(c.video_id); toast("เอาออกจากคิวแล้ว"); }
      else if (queue.add(c)) toast(`➕ เพิ่ม <b>${esc(c.title)}</b> เข้าคิวแล้ว`, "ok");
    };
    decorateCard(el);
    return el;
  }
  function decorateCard(el) {
    const b = jobs.get(el.dataset.vid);
    $(".ready", el).hidden = !(b && b.status === "done");
    $(".busy", el).hidden = !(b && ACTIVE.has(b.status));
    const q = $(".qadd", el); const inQ = queue.has(el.dataset.vid);
    q.classList.toggle("in", inQ); q.textContent = inQ ? "✓" : "+"; q.title = inQ ? "อยู่ในคิวแล้ว (กดเพื่อเอาออก)" : "เพิ่มเข้าคิว";
    const ap = $(".act.prep", el), aq = $(".act.q", el);
    if (ap) { ap.textContent = b && b.status === "done" ? "✓ พร้อมร้อง" : b && ACTIVE.has(b.status) ? "⏳ กำลังเตรียม" : "🎤 เตรียมไว้"; ap.classList.toggle("done", !!(b && b.status === "done")); ap.classList.toggle("busy", !!(b && ACTIVE.has(b.status))); }
    if (aq) { aq.textContent = inQ ? "✓ อยู่ในคิว" : "➕ เข้าคิว"; aq.classList.toggle("done", inQ); }
  }
  function decorateCards() { document.querySelectorAll(".card[data-vid]").forEach(decorateCard); }
  const briefToCard = (b) => ({ video_id: b.video_id, title: b.title, thumbnail: b.thumbnail, duration: b.duration, channel: "", views: null, job: b });

  /* ------------------------------------------------------------- views */
  function setNav(name) { document.querySelectorAll(".navbtn").forEach((a) => a.classList.toggle("active", a.dataset.nav === name)); }
  function spinner() { view.innerHTML = '<div class="spinner"></div>'; }
  let lastResults = [];
  let maxDuration = 1200;
  // Bumped on every route(); list pages check it after each await so a slow page
  // can't paint over the one the user navigated to next.
  let navToken = 0;

  async function renderHome() {
    setNav("home"); spinner();
    let data;
    const my = navToken;
    try { data = await api.get("/api/kara/home"); maxDuration = data.max_duration_sec || maxDuration; }
    catch (e) { if (my !== navToken) return; view.innerHTML = `<div class="empty"><div class="big">📡</div>โหลดหน้าแรกไม่ได้: ${esc(e.message)}<br><small>ตรวจสอบอินเทอร์เน็ตแล้วลองใหม่</small></div>`; return; }
    if (my !== navToken) return;
    view.innerHTML = "";
    const lib = [...jobs.byVideo.values()].filter((b) => b.status === "done").slice(0, 12);
    if (lib.length) {
      view.insertAdjacentHTML("beforeend", `<div class="section-title">🎤 เพลงที่พร้อมร้องแล้ว <small>ร้องได้ทันที ไม่ต้องรอ</small></div>`);
      const row = document.createElement("div"); row.className = "row";
      lib.forEach((b) => row.appendChild(makeCard(briefToCard(b))));
      view.appendChild(row);
    }
    for (const r of data.rows) {
      if (!r.results.length) continue;
      view.insertAdjacentHTML("beforeend", `<div class="section-title">${esc(r.title)} <small><a href="#/search?q=${encodeURIComponent(r.query)}">ดูทั้งหมด ›</a></small></div>`);
      const row = document.createElement("div"); row.className = "row";
      r.results.forEach((c) => row.appendChild(makeCard(c)));
      view.appendChild(row);
    }
    view.insertAdjacentHTML("beforeend", `<div class="empty" style="padding:30px"><small>เพลงทั้งหมดประมวลผลบนเครื่องของคุณเอง ไม่มีการอัปโหลดไปที่ไหน</small></div>`);
  }

  async function renderSearch(q) {
    setNav(null); $("#searchInput").value = q; spinner();
    let data;
    const my = navToken;
    try { data = await api.get(`/api/kara/search?q=${encodeURIComponent(q)}`); }
    catch (e) { if (my !== navToken) return; view.innerHTML = `<div class="empty"><div class="big">😵</div>${esc(e.message)}</div>`; return; }
    if (my !== navToken) return;
    lastResults = data.results; maxDuration = data.max_duration_sec || maxDuration;
    view.innerHTML = `<div class="section-title">ผลการค้นหา “${esc(q)}” <small>${data.results.length} เพลง</small></div>`;
    if (!data.results.length) { view.insertAdjacentHTML("beforeend", `<div class="empty"><div class="big">🔍</div>ไม่พบเพลง ลองคำค้นอื่นดูนะ</div>`); return; }
    const grid = document.createElement("div"); grid.className = "grid";
    data.results.forEach((c) => grid.appendChild(makeCard(c)));
    view.appendChild(grid);
  }

  let libView = "all"; // "all" | playlist id
  async function renderLibrary() {
    setNav("library"); spinner();
    const my = navToken;
    await jobs.loadLibrary().catch(() => {});
    if (my !== navToken) return;
    // Tick songs to clear out in one go. Only in the "ทุกเพลง" view: inside a
    // playlist the 🗑 is hidden on purpose (there you remove from the playlist,
    // not from the library), so there is nothing to bulk-delete there either.
    const picked = new Set();
    const draw = () => {
      const all = [...jobs.byVideo.values()];
      const done = libraryDone();
      const busy = all.filter((b) => ACTIVE.has(b.status));
      const failed = all.filter((b) => b.status === "error");
      const pl = libView === "all" ? null : playlists.get(libView);
      if (libView !== "all" && !pl) libView = "all";
      const list = pl ? pl.songs.map((v) => jobs.get(v)).filter((b) => b && b.status === "done") : done;
      view.innerHTML = `
        <div class="lib">
          <aside class="lib-rail">
            <h4>คลังเพลง</h4>
            <button class="railbtn ${!pl ? "active" : ""}" data-id="all">🎤 ทุกเพลง <small>${done.length}</small></button>
            <h4>เพลย์ลิสต์</h4>
            ${playlists.items.map((p) => `<button class="railbtn ${pl && pl.id === p.id ? "active" : ""}" data-id="${p.id}">📂 ${esc(p.name)} <small>${p.songs.length}</small></button>`).join("")}
            <button class="railbtn new" id="plNew">＋ สร้างเพลย์ลิสต์</button>
          </aside>
          <div class="lib-main">
            <div class="lib-head">
              <div class="section-title" style="margin:0">${pl ? "📂 " + esc(pl.name) : "🎤 พร้อมร้อง"} <small>${list.length} เพลง</small></div>
              <div class="lib-actions">
                ${!pl && picked.size ? `<button class="act danger" id="delPicked">🗑 ลบที่เลือก (${picked.size})</button><button class="act" id="pickNone">ยกเลิกการเลือก</button>` : ""}
                ${!pl && !picked.size && (list.length || failed.length) ? `<button class="act" id="pickAll">☑︎ เลือกทั้งหมด</button>` : ""}
                ${list.length ? `<button class="act" id="plPlayAll">▶ เล่นทั้งหมด</button><button class="act" id="plQueueAll">➕ เข้าคิวทั้งหมด</button>` : ""}
                ${pl ? `<button class="act" id="plRename">✏️ เปลี่ยนชื่อ</button><button class="act danger" id="plDelete">🗑 ลบเพลย์ลิสต์</button>` : ""}
              </div>
            </div>
            <div class="liblist" id="libList"></div>
            ${!pl && busy.length ? `<div class="section-title" style="margin-top:28px">⏳ กำลังเตรียม <small>${busy.length}</small></div><div class="liblist" id="libBusy"></div>` : ""}
            ${!pl && failed.length ? `<div class="section-title" style="margin-top:28px">⚠️ ไม่สำเร็จ <small>${failed.length}</small></div><div class="liblist" id="libFailed"></div>` : ""}
          </div>
        </div>`;
      const lm = $("#libList");
      if (!list.length) lm.innerHTML = `<div class="empty" style="padding:40px"><div class="big">${pl ? "📂" : "🎵"}</div>${pl ? "เพลย์ลิสต์นี้ยังว่าง — กดปุ่ม 📂 ที่เพลงในคลังเพื่อเพิ่ม" : "ยังไม่มีเพลงในคลัง<br><small>ค้นหาเพลงแล้วกด “ทำเป็นคาราโอเกะ”</small>"}</div>`;
      // Re-render on every tick so the "ลบที่เลือก (N)" count stays honest.
      const onPick = (vid, on) => { on ? picked.add(vid) : picked.delete(vid); draw(); };
      const pickOpts = (b) => (pl ? {} : { selectable: true, selected: picked.has(b.video_id), onPick });
      list.forEach((b) => lm.appendChild(libRow(b, { playlistId: pl ? pl.id : null, allowDelete: !pl, ...pickOpts(b) })));
      if ($("#libBusy")) busy.forEach((b) => $("#libBusy").appendChild(libRow({ ...b, title: b.title || "กำลังเตรียม…" }, { sub: stageTh(b.stage) })));
      if ($("#libFailed")) failed.forEach((b) => { const r = libRow(b, { allowDelete: true, sub: "ไม่สำเร็จ — เปิดเพลงเพื่อลองใหม่", ...pickOpts(b) }); lm.parentElement.querySelector("#libFailed").appendChild(r); });
      view.querySelectorAll(".railbtn[data-id]").forEach((btn) => btn.onclick = () => { libView = btn.dataset.id; picked.clear(); draw(); });
      if ($("#pickAll")) $("#pickAll").onclick = () => { [...list, ...failed].forEach((b) => picked.add(b.video_id)); draw(); };
      if ($("#pickNone")) $("#pickNone").onclick = () => { picked.clear(); draw(); };
      if ($("#delPicked")) $("#delPicked").onclick = async () => {
        const byId = new Map([...list, ...failed].map((b) => [b.video_id, b]));
        const items = [...picked].map((v) => byId.get(v)).filter(Boolean);
        if (await deleteManyFromLibrary(items)) picked.clear();
        draw();
      };
      $("#plNew").onclick = () => { const name = prompt("ชื่อเพลย์ลิสต์ใหม่"); if (name && name.trim()) { libView = playlists.create(name).id; draw(); } };
      if ($("#plRename")) $("#plRename").onclick = () => { const name = prompt("ชื่อใหม่", pl.name); if (name && name.trim()) { playlists.rename(pl.id, name); draw(); } };
      if ($("#plDelete")) $("#plDelete").onclick = () => { if (confirm(`ลบเพลย์ลิสต์ “${pl.name}”? (เพลงยังอยู่ในคลัง)`)) { playlists.remove(pl.id); libView = "all"; draw(); } };
      if ($("#plQueueAll")) $("#plQueueAll").onclick = () => { let n = 0; list.forEach((b) => { if (queue.add(briefToCard(b))) n++; }); toast(`➕ เพิ่มเข้าคิว ${n} เพลง`, "ok"); };
      if ($("#plPlayAll")) $("#plPlayAll").onclick = () => { list.slice(1).forEach((b) => queue.add(briefToCard(b))); autoplayNext = true; location.hash = `#/watch/${list[0].video_id}`; };
    };
    draw();
    const onChange = () => { if (location.hash.startsWith("#/library")) draw(); };
    ["kara:queue", "kara:playlists", "kara:library"].forEach((ev) => document.addEventListener(ev, onChange));
    pageCleanup = () => ["kara:queue", "kara:playlists", "kara:library"].forEach((ev) => document.removeEventListener(ev, onChange));
  }

  function queueListHTML(currentVid) {
    if (!queue.items.length) return `<p class="hint muted">คิวว่าง — กดปุ่ม <b>+</b> บนเพลงไหนก็ได้เพื่อเพิ่มเข้าคิว เพลงจะถูกเตรียมล่วงหน้าให้อัตโนมัติ</p>`;
    return `<div class="qlist">` + queue.items.map((c, i) => {
      const b = jobs.get(c.video_id);
      const st = b ? (b.status === "done" ? `<span class="qst ok">พร้อม</span>` : ACTIVE.has(b.status) ? `<span class="qst busy">${esc(stageTh(b.stage))}</span>` : `<span class="qst err">ไม่สำเร็จ</span>`) : `<span class="qst">รอเตรียม</span>`;
      return `<div class="qitem ${c.video_id === currentVid ? "now" : ""}" data-vid="${c.video_id}" draggable="true" title="ลากเพื่อสลับลำดับ">
        <span class="qn">${i + 1}</span>
        <img src="${esc(c.thumbnail || `https://i.ytimg.com/vi/${c.video_id}/default.jpg`)}" alt="" />
        <a class="qtitle" href="#/watch/${c.video_id}">${esc(c.title)}<br>${st} <small>${fmtDur(c.duration)}${c.by ? " · 👤 " + esc(c.by) : ""}</small></a>
        <span class="qbtns"><button data-act="up" title="เลื่อนขึ้น">↑</button><button data-act="down" title="เลื่อนลง">↓</button><button data-act="rm" title="เอาออก">✕</button></span>
      </div>`;
    }).join("") + `</div>
      <div class="qfoot"><label><input type="checkbox" id="autoNext" ${queue.autoNext ? "checked" : ""}/> จบเพลงแล้วเล่นเพลงถัดไปอัตโนมัติ</label><button class="linkbtn" id="qClear">ล้างคิว</button></div>`;
  }
  /** Picking a song out of the queue means: sing this one now. It leaves the
      waiting list and starts playing, from wherever it was clicked. */
  function playFromQueue(vid) {
    queue.remove(vid);
    if (location.hash === `#/watch/${vid}`) {
      // Already the song on screen -- the click still means "play", so make sure
      // it's running rather than doing nothing.
      if (window.__kara && window.__kara.ensurePlaying) window.__kara.ensurePlaying();
      return;
    }
    autoplayNext = true;
    location.hash = `#/watch/${vid}`;
  }
  function bindQueueList(root) {
    // The whole row is the target. Only the title text and the thumbnail used to
    // be, so the number, the "พร้อม · 5:32 · 👤" line and the padding around them
    // looked clickable and did nothing at all.
    root.querySelectorAll(".qitem").forEach((row) => row.onclick = (e) => {
      if (e.target.closest(".qbtns")) return; // ↑ ↓ ✕ keep their own jobs
      if (row.dataset.dragged === "1") { delete row.dataset.dragged; return; } // just dropped, not a click
      e.preventDefault();
      playFromQueue(row.dataset.vid);
    });

    /* ---- drag to reorder (the ↑ ↓ buttons still work, and are the way to do
            this by touch, where HTML5 drag events don't fire) ---- */
    const rows = [...root.querySelectorAll(".qitem")];
    let dragVid = null;
    rows.forEach((row) => {
      row.ondragstart = (e) => {
        if (e.target.closest(".qbtns")) { e.preventDefault(); return; }
        dragVid = row.dataset.vid;
        row.classList.add("dragging");
        try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", dragVid); } catch (_) {}
      };
      row.ondragover = (e) => {
        if (!dragVid || row.dataset.vid === dragVid) return;
        e.preventDefault();                       // required, or the drop never fires
        try { e.dataTransfer.dropEffect = "move"; } catch (_) {}
        // Show which side it would land on, so the drop isn't a guess.
        const half = e.offsetY > row.getBoundingClientRect().height / 2;
        row.classList.toggle("drop-below", half);
        row.classList.toggle("drop-above", !half);
      };
      row.ondragleave = () => row.classList.remove("drop-above", "drop-below");
      row.ondrop = (e) => {
        e.preventDefault();
        row.classList.remove("drop-above", "drop-below");
        if (!dragVid || row.dataset.vid === dragVid) return;
        const order = [...root.querySelectorAll(".qitem")].map((r) => r.dataset.vid);
        const from = order.indexOf(dragVid);
        let to = order.indexOf(row.dataset.vid);
        // Dropping on the lower half means "after this one"; account for the
        // dragged row leaving its old slot first.
        if (e.offsetY > row.getBoundingClientRect().height / 2) to += 1;
        if (from < to) to -= 1;
        queue.moveTo(dragVid, to);
      };
      row.ondragend = () => {
        row.classList.remove("dragging");
        rows.forEach((r) => r.classList.remove("drop-above", "drop-below"));
        if (dragVid) { const d = root.querySelector(`.qitem[data-vid="${dragVid}"]`); if (d) d.dataset.dragged = "1"; }
        dragVid = null;
      };
    });
    root.querySelectorAll(".qitem button").forEach((b) => b.onclick = (e) => {
      e.preventDefault(); const vid = b.closest(".qitem").dataset.vid;
      if (b.dataset.act === "rm") queue.remove(vid); else queue.move(vid, b.dataset.act === "up" ? -1 : 1);
    });
    const an = $("#autoNext", root); if (an) an.onchange = () => { queue.autoNext = an.checked; queue.save(); };
    const cl = $("#qClear", root); if (cl) cl.onclick = () => { if (confirm("ล้างคิวทั้งหมด?")) queue.clear(); };
  }

  function renderQueuePage() {
    setNav("queue");
    const draw = () => {
      view.innerHTML = `<div class="section-title">📋 คิวเพลง <small>${queue.items.length} เพลง</small></div>
        ${queue.items.length ? `<a class="bigbtn" id="qStart" style="max-width:420px;margin-bottom:18px" href="#/watch/${queue.items[0].video_id}">▶ เริ่มร้องจากเพลงแรก</a>` : ""}
        <div class="qwrap">${queueListHTML(null)}</div>`;
      bindQueueList(view);
      // This was a bare <a href>, so it navigated without arming autoplay and the
      // song just sat at 0:00. Same handling as clicking the song in the list:
      // it's playing now, so it leaves the waiting list.
      const start = $("#qStart", view);
      if (start) start.onclick = (e) => {
        e.preventDefault();
        const first = queue.items[0]; if (!first) return;
        playFromQueue(first.video_id);
      };
    };
    draw();
    document.addEventListener("kara:queue", draw);
    pageCleanup = () => document.removeEventListener("kara:queue", draw);
  }

  /* ------------------------------------------------- karaoke audio engine */
  class KaraEngine {
    constructor() {
      this.ctx = null; this.buffers = null; this.master = null;
      this.vocal = 0; this.music = 1; this.pitch = 0; this.tempo = 1;
      this.playing = false; this.startOffset = 0; this.startCtx = 0;
      // plain path
      this.sources = null; this.vocalGain = null; this.musicGain = null;
      // shift path
      this.ST = null; this.shifter = null; this.shiftGain = null; this.mixed = null; this.mixDirty = true;
      this.remixTimer = null; this.bufferSize = 1024;
      this.onended = null;
      // Loudness normalisation: every song is brought to TARGET_LUFS (what streaming
      // services use) with a hard limiter after the master gain so boosts cannot clip.
      this.lufs = null; this.normOn = false; this.limiter = null;
    }
    static TARGET_LUFS = -14;
    static MAX_DB = 12;
    get normDb() {
      if (!this.normOn || this.lufs == null) return 0;
      return clamp(KaraEngine.TARGET_LUFS - this.lufs, -KaraEngine.MAX_DB, KaraEngine.MAX_DB);
    }
    get normGain() { return Math.pow(10, this.normDb / 20); }
    _applyNorm() { if (this.master) this.master.gain.setTargetAtTime(this.normGain, this.ctx.currentTime, 0.05); }
    setLoudness(lufs) { this.lufs = lufs; this._applyNorm(); }
    setNorm(on) { this.normOn = on; this._applyNorm(); }
    async load(vocalsUrl, musicUrl) {
      if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      const fetchBuf = async (u) => this.ctx.decodeAudioData(await (await fetch(u)).arrayBuffer());
      const [v, m] = await Promise.all([fetchBuf(vocalsUrl), fetchBuf(musicUrl)]);
      this.buffers = { vocals: v, music: m };
      this.master = this.ctx.createGain();
      const lim = this.ctx.createDynamicsCompressor();
      lim.threshold.value = -1.5; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.12;
      this.master.connect(lim); lim.connect(this.ctx.destination); this.limiter = lim;
      this._applyNorm();
      this.vocalGain = this.ctx.createGain(); this.musicGain = this.ctx.createGain();
      this.vocalGain.connect(this.master); this.musicGain.connect(this.master);
      this.shiftGain = this.ctx.createGain(); this.shiftGain.connect(this.master);
      this.setVocal(this.vocal); this.setMusic(this.music);
    }
    get duration() { return this.buffers ? this.buffers.music.duration : 0; }
    get useShift() { return this.pitch !== 0 || this.tempo !== 1; }
    // SoundTouch reports the *source* position it has consumed, which runs ahead of what the
    // speakers are playing by its internal sequence/overlap window plus two ScriptProcessor
    // buffers. Measured ~0.15 s at 1024 frames; subtract so sync against YouTube stays honest.
    get latency() { return this.shifter ? (this.bufferSize * 2) / this.ctx.sampleRate + 0.11 : 0; }
    get currentTime() {
      if (!this.ctx) return 0;
      if (!this.playing) return this.startOffset;
      if (this.shifter) return clamp(this.shifter.timePlayed - this.latency, 0, this.duration);
      return this.startOffset + (this.ctx.currentTime - this.startCtx);
    }
    _stopPlain() { if (this.sources) { this.sources.forEach((s) => { s.onended = null; try { s.stop(); } catch (_) {} }); this.sources = null; } }
    _stopShift() { if (this.shifter) { try { this.shifter.disconnect(); } catch (_) {} this.shifter = null; } }
    async _ensureST() { if (!this.ST) this.ST = await import("/kara/vendor/soundtouch.js"); }
    _mix() {
      const { vocals, music } = this.buffers;
      const len = Math.max(vocals.length, music.length);
      const out = this.ctx.createBuffer(2, len, music.sampleRate);
      const vg = this.vocal * this.vocal, mg = this.music;
      for (let ch = 0; ch < 2; ch++) {
        const o = out.getChannelData(ch);
        const m = music.getChannelData(Math.min(ch, music.numberOfChannels - 1));
        const v = vocals.getChannelData(Math.min(ch, vocals.numberOfChannels - 1));
        for (let i = 0; i < len; i++) o[i] = (m[i] || 0) * mg + (v[i] || 0) * vg;
      }
      this.mixed = out; this.mixDirty = false;
    }
    async play(at) {
      if (!this.buffers) return;
      if (this.ctx.state === "suspended") await this.ctx.resume();
      const off = clamp(at ?? this.startOffset, 0, this.duration);
      this._stopPlain(); this._stopShift();
      if (this.useShift) {
        await this._ensureST();
        if (this.mixDirty || !this.mixed) this._mix();
        const sh = new this.ST.PitchShifter(this.ctx, this.mixed, this.bufferSize, () => { if (this.onended) this.onended(); });
        sh.pitchSemitones = this.pitch; sh.tempo = this.tempo;
        sh.percentagePlayed = off / this.duration;
        sh.connect(this.shiftGain);
        this.shifter = sh;
      } else {
        const mk = (buf, gain) => { const s = this.ctx.createBufferSource(); s.buffer = buf; s.connect(gain); s.start(0, off); return s; };
        this.sources = [mk(this.buffers.vocals, this.vocalGain), mk(this.buffers.music, this.musicGain)];
        this.sources[1].onended = () => { if (this.playing && this.onended) this.onended(); };
      }
      this.startCtx = this.ctx.currentTime; this.startOffset = off; this.playing = true;
    }
    pause() { if (!this.playing) return; this.startOffset = this.currentTime; this._stopPlain(); this._stopShift(); this.playing = false; }
    seek(t) { if (this.playing) this.play(t); else this.startOffset = clamp(t, 0, this.duration); }
    _restart() { if (this.playing) this.play(this.currentTime); }
    _scheduleRemix() {
      this.mixDirty = true;
      if (!this.useShift) return;
      clearTimeout(this.remixTimer);
      this.remixTimer = setTimeout(() => this._restart(), 250);
    }
    setVocal(v) { this.vocal = v; if (this.vocalGain) this.vocalGain.gain.setTargetAtTime(v * v, this.ctx.currentTime, 0.03); this._scheduleRemix(); }
    setMusic(v) { this.music = v; if (this.musicGain) this.musicGain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.03); this._scheduleRemix(); }
    setPitch(semi) {
      semi = clamp(Math.round(semi), -6, 6);
      const wasShift = this.useShift; this.pitch = semi;
      if (this.shifter && this.useShift) this.shifter.pitchSemitones = semi;
      if (wasShift !== this.useShift) this._restart();
    }
    setTempo(t) {
      t = clamp(t, 0.5, 1.5);
      const wasShift = this.useShift; this.tempo = t;
      if (this.shifter && this.useShift) this.shifter.tempo = t;
      if (wasShift !== this.useShift) this._restart();
    }
    destroy() { this.pause(); clearTimeout(this.remixTimer); if (this.ctx) { this.ctx.close(); this.ctx = null; } this.buffers = null; }
  }

  /* ------------------------------------------------------------ mic */
  class MicChain {
    constructor() { this.ctx = null; this.stream = null; this.nodes = null; this.volume = 0.8; this.echo = 0.35; this.enabled = false; this.wasOn = false; this.pitchNode = null; this.onPitch = null; this.assist = false; this.strength = 0.8; this.melody = null; this.testOsc = null; }
    async _ensureWorklet(ctx) {
      if (ctx.__karaPitchLoaded) return true;
      try { await ctx.audioWorklet.addModule("/kara/pitch-worklet.js"); ctx.__karaPitchLoaded = true; return true; }
      catch (e) { console.warn("pitch worklet unavailable", e); return false; }
    }
    _makePitchNode(ctx) {
      const node = new AudioWorkletNode(ctx, "kara-pitch", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      node.port.onmessage = (e) => { if (e.data.type === "pitch" && this.onPitch) this.onPitch(e.data); };
      node.port.postMessage({ type: "config", assist: this.assist, strength: this.strength });
      if (this.melody) node.port.postMessage({ type: "melody", f0: this.melody.f0, hop: this.melody.hop });
      return node;
    }
    setAssist(on) { this.assist = on; if (this.pitchNode) this.pitchNode.port.postMessage({ type: "config", assist: on }); }
    setStrength(s) { this.strength = s; if (this.pitchNode) this.pitchNode.port.postMessage({ type: "config", strength: s }); }
    setShift(semi) { if (this.pitchNode) this.pitchNode.port.postMessage({ type: "config", shift: semi }); }
    setMode(mode) { if (this.pitchNode) this.pitchNode.port.postMessage({ type: "config", mode }); }
    setMelody(f0Array, hop) { this.melody = { f0: f0Array, hop }; if (this.pitchNode) this.pitchNode.port.postMessage({ type: "melody", f0: f0Array, hop }); }
    setTime(t) { if (this.pitchNode) this.pitchNode.port.postMessage({ type: "time", t }); }
    _impulse(ctx, seconds = 1.6, decay = 2.5) {
      const rate = ctx.sampleRate, len = Math.floor(rate * seconds), buf = ctx.createBuffer(2, len, rate);
      for (let ch = 0; ch < 2; ch++) { const d = buf.getChannelData(ch); for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay); }
      return buf;
    }
    async enable(ctx) {
      if (this.enabled) return;
      this.ctx = ctx;
      let src;
      if (this.testTone) {
        // synthetic singer for testing without a mic (also lets automated tests exercise the chain)
        this.testOsc = ctx.createOscillator(); this.testOsc.type = "sawtooth"; this.testOsc.frequency.value = this.testTone; this.testOsc.start();
        const g = ctx.createGain(); g.gain.value = 0.2; this.testOsc.connect(g); src = g; this.stream = { getTracks: () => [] };
      } else {
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, latency: 0 }, video: false });
        src = ctx.createMediaStreamSource(this.stream);
      }
      const hasWorklet = await this._ensureWorklet(ctx);
      this.pitchNode = hasWorklet ? this._makePitchNode(ctx) : null;
      const inGain = ctx.createGain();
      const dry = ctx.createGain();
      const delay = ctx.createDelay(1.0); delay.delayTime.value = 0.26;
      const fb = ctx.createGain(); fb.gain.value = 0.35;
      const wet = ctx.createGain();
      const conv = ctx.createConvolver(); conv.buffer = this._impulse(ctx);
      const rev = ctx.createGain();
      const hp = ctx.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 90;
      src.connect(hp);
      if (this.pitchNode) { hp.connect(this.pitchNode); this.pitchNode.connect(inGain); } else hp.connect(inGain);
      inGain.connect(dry); dry.connect(ctx.destination);
      inGain.connect(delay); delay.connect(fb); fb.connect(delay); delay.connect(wet); wet.connect(ctx.destination);
      inGain.connect(conv); conv.connect(rev); rev.connect(ctx.destination);
      this.nodes = { src, hp, inGain, dry, delay, fb, wet, conv, rev };
      this.enabled = true;
      this.setVolume(this.volume); this.setEcho(this.echo);
    }
    disable() {
      if (!this.enabled) return;
      Object.values(this.nodes).forEach((n) => { try { n.disconnect(); } catch (_) {} });
      if (this.pitchNode) { try { this.pitchNode.disconnect(); } catch (_) {} this.pitchNode = null; }
      if (this.testOsc) { try { this.testOsc.stop(); } catch (_) {} this.testOsc = null; }
      this.stream.getTracks().forEach((t) => t.stop());
      this.nodes = null; this.stream = null; this.enabled = false;
    }
    setVolume(v) { this.volume = v; if (this.nodes) this.nodes.inGain.gain.setTargetAtTime(v * 1.5, this.ctx.currentTime, 0.02); }
    setEcho(x) {
      this.echo = x;
      if (!this.nodes) return;
      const t = this.ctx.currentTime;
      this.nodes.wet.gain.setTargetAtTime(x * 0.55, t, 0.02);
      this.nodes.fb.gain.setTargetAtTime(0.25 + x * 0.3, t, 0.02);
      this.nodes.rev.gain.setTargetAtTime(x * 0.45, t, 0.02);
    }
  }
  const mic = new MicChain();

  /* ---------------------------------------------------- youtube iframe */
  let ytReady = null;
  function loadYT() {
    if (ytReady) return ytReady;
    ytReady = new Promise((res) => {
      window.onYouTubeIframeAPIReady = () => res(window.YT);
      const s = document.createElement("script"); s.src = "https://www.youtube.com/iframe_api"; document.head.appendChild(s);
      setTimeout(() => res(window.YT || null), 8000);
    });
    return ytReady;
  }

  /* ---------------------------------------------------------- watch view */
  let pageCleanup = null;
  let autoplayNext = false;
  // Settings that survive switching songs.
  /** Vocal level every song opens on: a quiet guide, matching the "ไกด์เบา ๆ" preset. */
  const GUIDE_VOCAL = 0.3;
  const prefs = { vocal: GUIDE_VOCAL, music: 1, pitch: 0, tempo: 1, // Loudness matching across songs is off unless it's been switched on: it changes
    // the balance the singer set up against their speakers, song to song.
    norm: localStorage.getItem("kara.norm") === "1", lyricsOn: localStorage.getItem("kara.lyrics") !== "0", lyricsPos: localStorage.getItem("kara.lyricsPos") || "below", assist: localStorage.getItem("kara.assist") === "1", assistStrength: +(localStorage.getItem("kara.assistStrength") || 0.8), noteStrip: localStorage.getItem("kara.noteStrip") !== "0" };

  let watchToken = 0;
  async function renderWatch(vid) {
    setNav(null); view.classList.add("watch-page");
    // Guard against a stale page finishing its async setup after the user moved on:
    // every await below re-checks alive() and bails out, and cleanup is registered
    // before the first await so route() can tear this page down at any point.
    const myToken = ++watchToken;
    const alive = () => watchToken === myToken;
    const wantAutoplay = autoplayNext; autoplayNext = false;
    const known = lastResults.find((c) => c.video_id === vid) || queue.items.find((c) => c.video_id === vid) || null;
    let brief = jobs.get(vid) || null;
    const title0 = (known && known.title) || (brief && brief.title) || "";
    const card = { video_id: vid, title: title0, thumbnail: known ? known.thumbnail : brief && brief.thumbnail, duration: known ? known.duration : brief && brief.duration, channel: known ? known.channel : "" };

    view.innerHTML = `
      <div class="watch">
        <div>
          <div class="player-wrap" id="playerWrap">
            <div id="yt"></div>
            <img class="poster" id="poster" hidden alt="" />
            <div class="kara-seg" id="karaTag" hidden title="Karaoke On = ตัดเสียงนักร้อง (ร้องเอง) · Off = ได้ยินเสียงนักร้อง · คีย์ V">
              <span class="lbl">Karaoke</span><button type="button" data-v="on">On</button><button type="button" data-v="off">Off</button>
            </div>
            <div class="audio-only-note" id="audioOnlyNote" hidden>วิดีโอนี้เจ้าของไม่อนุญาตให้ฝัง — เล่นเฉพาะเสียง</div>
            <div class="lyric-overlay" id="lyricOverlay" hidden>
              <div class="ly cur" id="lyCur"></div>
              <div class="ly next" id="lyNext"></div>
            </div>
          </div>
          <div class="note-strip" id="noteStrip" hidden><canvas id="noteCanvas"></canvas><div class="score" id="scoreBox"></div></div>
          <div class="lyric-below" id="lyricBelow" hidden></div>
          <div class="watch-head">
            <div>
              <div class="watch-title" id="wTitle">${esc(title0)}</div>
              <div class="watch-sub" id="wSub">${card.channel ? `<span>${esc(card.channel)}</span>` : ""}</div>
            </div>
            <button class="qbtn" id="qToggle"></button>
          </div>
          <div class="transport" id="transport" hidden>
            <button class="pp" id="ppBtn" aria-label="เล่น/หยุด">▶</button>
            <button class="nx" id="nextBtn" title="เพลงถัดไปในคิว (N)" aria-label="เพลงถัดไป">⏭</button>
            <div class="kara-seg bar" id="voiceBtn" hidden title="Karaoke On = ตัดเสียงนักร้อง · Off = ได้ยินเสียงนักร้อง · คีย์ V"><span class="lbl">Karaoke</span><button type="button" data-v="on">On</button><button type="button" data-v="off">Off</button></div>
            <span class="time" id="tCur">0:00</span>
            <input type="range" class="seek" id="seek" min="0" max="1000" value="0" />
            <span class="time" id="tDur">0:00</span>
          </div>
          <div class="panel" id="panel"></div>
          <div class="panel lyrics" id="lyricsPanel" hidden></div>
          <div class="panel mic" id="micPanel" hidden></div>
        </div>
        <aside class="side">
          <div class="side-block">
            <h4>📋 คิวเพลง <small id="qCount"></small></h4>
            <div id="queueBox"></div>
          </div>
          <div class="side-block" id="libBlock" hidden>
            <h4>🎤 คลังเพลง <small><select id="libPick"></select> <button class="linkbtn" id="libClose">ซ่อน</button></small></h4>
            <div class="liblist compact" id="libCol"></div>
          </div>
          <div class="side-block" id="partyBlock" hidden>
            <h4>🎉 ปาร์ตี้ <small><button class="linkbtn" id="partyClose">ซ่อน</button></small></h4>
            <div id="partyCol"></div>
          </div>
          <div class="side-block">
            <h4>🔎 หาเพลงถัดไป <small>เตรียมไว้ล่วงหน้าได้เลย</small></h4>
            <form class="side-search" id="sideSearch" autocomplete="off">
              <input id="sideQ" type="search" placeholder="ชื่อเพลง หรือ ศิลปิน" aria-label="ค้นหาเพลงถัดไป" />
              <button type="submit" aria-label="ค้นหา">ค้นหา</button>
            </form>
            <div class="side-sub" id="sideTitle">เพลงที่เกี่ยวข้อง</div>
            <div class="list" id="sideList"><div class="spinner"></div></div>
          </div>
        </aside>
      </div>`;

    const panel = $("#panel");
    const engine = new KaraEngine();
    // Start every song on the 30% guide: enough of the original singer to follow
    // the tune without drowning you out. Turning it down (or up) applies to the
    // song you're on; the next one starts from the guide again.
    prefs.vocal = GUIDE_VOCAL;
    engine.vocal = prefs.vocal; engine.music = prefs.music; engine.pitch = prefs.pitch; engine.tempo = prefs.tempo; engine.normOn = prefs.norm;
    let player = null, playerOk = false, audioOnly = false, karaOn = false, syncTimer = null, uiTimer = null;
    let seeking = false, ended = false, shiftNoteTimer = null, captionsHidden = false;
    // macOS Low Power Mode (and similar power saving) pauses the video on its own
    // while Web Audio keeps going -- measured: the video went to PAUSED with zero
    // pauseVideo() calls from us. Tell our own pauses apart from those so we can put
    // the picture back without overriding a singer who actually pressed pause.
    let selfPaused = false, resumeTries = 0;
    // Auto-advance / queue-click arrives here wanting the next song to just play. A single
    // playVideo() in onReady is unreliable: some webviews (and YouTube's own embed) leave the
    // player sitting "cued" at 0:00 and drop that first call, so the song looks loaded but
    // never starts. Keep nudging it until it actually reaches PLAYING (bounded so a genuinely
    // blocked player doesn't spin forever).
    let pendingAutoplay = wantAutoplay, autoplayKicks = 0;
    const kickAutoplay = () => { if (!pendingAutoplay || !playerOk) return; autoplayKicks++; try { player.mute(); player.playVideo(); } catch (_) {} };
    let lyrics = null, lyricsSearched = false, lyricIdx = -2, lyricTimer = null;
    window.__kara = { engine, mic, queue, get player() { return player; }, get karaOn() { return karaOn; }, get audioOnly() { return audioOnly; }, get theater() { return document.body.classList.contains("theater"); }, get score() { return score; }, get melody() { return melody; }, get lastPitch() { return lastPitch; },
      // Whether we're still trying to get the embed playing -- the difference between
      // "the video chose not to start" and "nothing asked it to", which is otherwise
      // invisible from outside this closure.
      get pendingAutoplay() { return pendingAutoplay; }, get autoplayKicks() { return autoplayKicks; } };
    // Declared up here, not where they're built: pageCleanup below closes over them
    // and can run while the awaits further down are still pending.
    let offJobs = () => {}, onKey = null, onVisible = null, onStartGesture = null;
    pageCleanup = () => {
      watchToken++; // invalidates this page's pending awaits
      offJobs(); clearInterval(syncTimer); clearInterval(uiTimer); clearTimeout(shiftNoteTimer); clearInterval(lyricTimer); clearTimeout(asrPollTimer);
      clearTimeout(melodyPollTimer); clearInterval(micClock); clearInterval(posClock); if (stripRaf) cancelAnimationFrame(stripRaf); mic.onPitch = null;
      if (onKey) document.removeEventListener("keydown", onKey);
      if (onVisible) document.removeEventListener("visibilitychange", onVisible);
      if (onStartGesture) ["pointerdown", "touchstart", "keydown"].forEach((ev) => document.removeEventListener(ev, onStartGesture, true));
      document.removeEventListener("kara:queue", drawQueue);
      ["kara:playlists", "kara:library", "kara:queue"].forEach((ev) => document.removeEventListener(ev, onLibEvt));
      ["kara:party", "kara:queue"].forEach((ev) => document.removeEventListener(ev, onPartyEvt));
      delete window.__kara.toggleLib; delete window.__kara.toggleParty; delete window.__kara.ensurePlaying;
      clearTimeout(idleTimer); setTheater(false);
      ["mousemove", "mousedown", "wheel", "keydown", "touchstart"].forEach((ev) => document.removeEventListener(ev, onActivity));
      if (mic.enabled) { mic.disable(); mic.wasOn = true; }
      engine.destroy(); try { player && player.destroy(); } catch (_) {}
    };

    /* ---- theater mode: no mouse activity while playing -> video + lyrics fill the window ---- */
    const IDLE_MS = 15000;
    let idleTimer = null, theater = false;
    function setTheater(on) {
      if (document.body.classList.contains("theater") === on) return;
      theater = on;
      document.body.classList.toggle("theater", on);
      if (on) window.dispatchEvent(new Event("resize"));
    }
    function armIdle() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { if (isPlaying() && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "TEXTAREA") setTheater(true); else armIdle(); }, IDLE_MS);
    }
    const onActivity = () => { setTheater(false); armIdle(); };
    ["mousemove", "mousedown", "wheel", "keydown", "touchstart"].forEach((ev) => document.addEventListener(ev, onActivity, { passive: true }));
    armIdle();

    /* ---- library column (opened from the nav while a song plays) ---- */
    let libOpen = localStorage.getItem("kara.libcol") === "1";
    let libColView = "all";
    function drawLibCol() {
      const blk = $("#libBlock"); if (!blk) return;
      blk.hidden = !libOpen;
      if (!libOpen) return;
      const sel = $("#libPick");
      sel.innerHTML = `<option value="all">ทุกเพลง</option>` + playlists.items.map((p) => `<option value="${p.id}" ${libColView === p.id ? "selected" : ""}>📂 ${esc(p.name)}</option>`).join("");
      sel.value = playlists.get(libColView) ? libColView : "all";
      const pl = playlists.get(sel.value);
      const list = (pl ? pl.songs.map((v) => jobs.get(v)).filter((b) => b && b.status === "done") : libraryDone()).filter((b) => b.video_id !== vid);
      const col = $("#libCol"); col.innerHTML = list.length ? "" : `<p class="hint muted">ยังไม่มีเพลงพร้อมร้อง</p>`;
      list.forEach((b) => col.appendChild(libRow(b, { playlistId: pl ? pl.id : null })));
    }
    $("#libPick").onchange = (e) => { libColView = e.target.value; drawLibCol(); };
    $("#libClose").onclick = () => { libOpen = false; localStorage.setItem("kara.libcol", "0"); drawLibCol(); };
    window.__kara.toggleLib = () => { libOpen = !libOpen; localStorage.setItem("kara.libcol", libOpen ? "1" : "0"); drawLibCol(); if (libOpen) $("#libBlock").scrollIntoView({ behavior: "smooth", block: "start" }); };
    const onLibEvt = () => drawLibCol();
    ["kara:playlists", "kara:library", "kara:queue"].forEach((ev) => document.addEventListener(ev, onLibEvt));
    drawLibCol();

    /* ---- party column (opened from the nav while a song plays) ----
       Navigating to #/party would run this page's cleanup, which destroys the audio engine
       and the YouTube player -- i.e. the music stops dead. The host needs the QR code and the
       guest list *while* a song is playing, so show the same controls in the sidebar instead,
       exactly like the library column above. */
    let partyOpen = false, partyUrl = null;
    async function drawPartyCol() {
      const blk = $("#partyBlock"); if (!blk) return;
      blk.hidden = !partyOpen;
      if (!partyOpen) return;
      const s = party.state || {};
      const urls = s.lan_urls || [];
      if (s.on && !partyUrl) partyUrl = s.lan_url || (urls[0] && urls[0].url) || null;
      const col = $("#partyCol"); if (!col) return;
      col.innerHTML = `
        <div class="toggle-row">
          <div class="lbl">โหมดปาร์ตี้ <small>${s.on ? "เปิดอยู่ — เพื่อนต่อคิวจากมือถือได้" : "ให้เพื่อนใน Wi-Fi เดียวกันต่อคิวจากมือถือ"}</small></div>
          <button class="switch sm ${s.on ? "on" : ""}" id="partyColSwitch" aria-label="เปิด/ปิดปาร์ตี้"></button>
        </div>
        ${s.on ? `
          ${partyUrl ? `<div class="party-qr compact"><img src="/api/qr?url=${encodeURIComponent(partyUrl)}" alt="QR" /><div class="url">${esc(partyUrl)}</div></div>`
                     : `<div class="error-box">หา IP ในวง Wi-Fi ไม่เจอ — ตรวจว่าเครื่องต่อ Wi-Fi อยู่</div>`}
          ${urls.length > 1 ? `<div class="net-pick">
            <div class="hint tiny">มือถือต่อไม่ได้? เครื่องนี้อยู่หลายเครือข่าย ลองสลับเป็นอีกวง:</div>
            ${urls.map((u) => `<button class="netbtn ${u.url === partyUrl ? "on" : ""}" data-url="${esc(u.url)}">${esc(u.ip)}<small>${u.wifi ? "Wi-Fi" : u.primary ? "เน็ตหลัก" : esc(u.iface || "อื่น ๆ")}</small></button>`).join("")}
          </div>` : ""}
          <div class="lic-meta"><div><span>เพลงในคิว</span><b>${(s.queue || []).length}</b></div><div><span>คนที่ต่อคิวแล้ว</span><b>${(s.guests || []).join(", ") || "—"}</b></div></div>` : ""}`;
      col.querySelectorAll(".netbtn").forEach((b) => b.onclick = () => { partyUrl = b.dataset.url; drawPartyCol(); });
      const sw = $("#partyColSwitch", col);
      if (sw) sw.onclick = async () => {
        try { await party.setOn(!party.on); partyUrl = null; toast(party.on ? "🎉 เปิดปาร์ตี้แล้ว — ให้เพื่อนสแกน QR ได้เลย" : "ปิดปาร์ตี้แล้ว"); }
        catch (e) { toast(e.message, "err"); }
        drawPartyCol();
      };
    }
    $("#partyClose").onclick = () => { partyOpen = false; drawPartyCol(); };
    window.__kara.toggleParty = () => { partyOpen = !partyOpen; drawPartyCol(); if (partyOpen) $("#partyBlock").scrollIntoView({ behavior: "smooth", block: "start" }); };
    // A guest tapped "เพลงถัดไป" on their phone. Playback stays ours: the phone
    // only raised party.skip_seq over the network, and this is the one place the
    // player actually moves. null means "not seeded yet" -- seeding from the
    // first state we see, rather than from 0, is what stops an old request from
    // firing the moment this page opens or the host comes back from the library.
    // One skip however far the counter jumped: two guests tapping together is
    // one song skipped, not two.
    let lastSkipSeq = party.state ? Number(party.state.skip_seq) || 0 : null;
    const onPartyEvt = () => {
      drawPartyCol();
      const seq = (party.state && Number(party.state.skip_seq)) || 0;
      if (lastSkipSeq === null) { lastSkipSeq = seq; return; }
      if (seq === lastSkipSeq) return;
      lastSkipSeq = seq;
      if (!party.on) return;
      const who = (party.state && party.state.skip_by) || "";
      toast(who ? `⏭ ${esc(who)} กดเพลงถัดไป` : "⏭ เพลงถัดไป");
      playNext(false);
    };
    ["kara:party", "kara:queue"].forEach((ev) => document.addEventListener(ev, onPartyEvt));

    /* ---- queue box ---- */
    function drawQueue() {
      $("#qCount").textContent = queue.items.length ? `${queue.items.length} เพลง` : "";
      const box = $("#queueBox"); box.innerHTML = queueListHTML(vid); bindQueueList(box);
      const t = $("#qToggle"); const inQ = queue.has(vid);
      t.textContent = inQ ? "✓ อยู่ในคิว" : "➕ เพิ่มเข้าคิว"; t.classList.toggle("in", inQ);
    }
    $("#qToggle").onclick = () => { if (queue.has(vid)) queue.remove(vid); else queue.add({ ...card, title: $("#wTitle").textContent || title0 }); };
    document.addEventListener("kara:queue", drawQueue);
    drawQueue();

    function playNext(auto = false) {
      const nx = queue.shift(vid);
      if (!nx) { if (!auto) toast("ไม่มีเพลงถัดไปในคิว"); return false; }
      autoplayNext = true;
      location.hash = `#/watch/${nx.video_id}`;
      return true;
    }
    function onEnded() {
      if (ended) return; ended = true;
      if (queue.autoNext && queue.items.some((c) => c.video_id !== vid)) { toast("⏭ เพลงถัดไป…"); setTimeout(() => playNext(true), 800); }
    }
    engine.onended = () => { if (audioOnly) { engine.pause(); engine.startOffset = 0; onEnded(); } };

    /* ---- YouTube player ---- */
    const YT = await loadYT();
    if (!alive()) return;
    if (YT) {
      player = new YT.Player("yt", {
        videoId: vid, width: "100%", height: "100%",
        // autoplay=1 *with* mute=1 when we mean to start the song. Muted autoplay is
        // what every autoplay policy actually permits; autoplay=1 alone asks to start
        // with sound and is refused, which is why the video sat on its play button
        // while the stems played. Calling player.mute() then playVideo() doesn't cover
        // it either -- both are async postMessages and the play tends to be judged
        // before the mute lands, which is exactly why a later tap did start it. In
        // karaoke the embed is meant to be silent anyway; setKara(false) un-mutes it.
        //
        // controls/disablekb off: YouTube's own UI carries a volume slider (and 'm'
        // unmutes from the keyboard). Reaching for either during karaoke un-mutes the
        // original vocals on top of the separated stems -- two versions of the song at
        // once. The app supplies its own transport and karaoke controls, so the embed
        // is picture only; audio always comes from the stems.
        // cc_load_policy=0 keeps captions off declaratively, so we don't have to tear
        // the captions module out of a running player (which was pausing it -- see
        // hideYtCaptions).
        playerVars: { rel: 0, modestbranding: 1, playsinline: 1, origin: location.origin, enablejsapi: 1, autoplay: wantAutoplay ? 1 : 0, mute: wantAutoplay ? 1 : 0, controls: 0, disablekb: 1, cc_load_policy: 0, iv_load_policy: 3 },
        events: {
          // Auto-advance calls playVideo() outside any click, which the webview's autoplay
          // policy blocks for audible media -- the next song would load and sit paused at
          // 0:00. Start it muted (always allowed); onDone() enables karaoke, which keeps the
          // YouTube video muted anyway and plays the real audio from the separated stems.
          onReady: () => { if (!alive()) return; playerOk = true; $("#transport").hidden = false; updateDur(); applyYtVolume();
            kickAutoplay(); },
          onError: (e) => { if ([101, 150, 100, 2].includes(e.data)) goAudioOnly(); },
          onStateChange: (e) => onYTState(e.data),
        },
      });
    } else goAudioOnly();

    function goAudioOnly() {
      audioOnly = true; playerOk = false;
      $("#yt").hidden = true;
      const p = $("#poster"); p.src = card.thumbnail || `https://i.ytimg.com/vi/${vid}/maxresdefault.jpg`; p.hidden = false;
      $("#audioOnlyNote").hidden = false;
      $("#transport").hidden = !(brief && brief.status === "done");
      renderPanel();
    }
    // Our lyric overlay replaces YouTube's own captions. The captions module loads lazily
    // (and re-enables from the viewer's YouTube preference), so switch it off on ready AND
    // every time playback starts. Both APIs are undocumented-but-long-standing.
    function hideYtCaptions() {
      if (!player) return;
      try { player.setOption("captions", "track", {}); } catch (_) {}
      try { player.unloadModule("captions"); } catch (_) {}
      try { player.unloadModule("cc"); } catch (_) {}
    }
    function onYTState(s) {
      // Retry the auto-advance start while the embed is still parked at 0:00 (cued/unstarted);
      // stop once it's actually playing/buffering or after a bounded number of nudges.
      if (pendingAutoplay) {
        // Only PLAYING counts as started. A blocked embed still reports BUFFERING on
        // its way to being refused, and treating that as success disarmed both the
        // retry and the tap-to-start below while the video sat at 0:00.
        if (s === YT.PlayerState.PLAYING) {
          pendingAutoplay = false;
          // The stems started without waiting for the embed (see startPlayback), so
          // the video is behind. Move it to the audio rather than yanking the audio
          // back to 0 -- the singer is already partway into the song.
          // Only when they're actually apart: a seek re-buffers, and doing it for a
          // fraction of a second just interrupts a video that had started fine.
          if (karaOn && engine.playing) {
            try { if (Math.abs(engine.currentTime - player.getCurrentTime()) > 0.5) player.seekTo(engine.currentTime, true); } catch (_) {}
          }
        } else if ((s === YT.PlayerState.CUED || s === YT.PlayerState.UNSTARTED) && autoplayKicks < 10) kickAutoplay();
      }
      // Once, on the first play -- not on every PLAYING. unloadModule() rips modules
      // out of a running player, and doing that each time it started produced exactly
      // the flapping the trace showed: play, stall, play, pause, over and over, which
      // read as "the video sometimes plays and sometimes doesn't".
      if (s === YT.PlayerState.PLAYING && !captionsHidden) { captionsHidden = true; hideYtCaptions(); }
      if (s === YT.PlayerState.PLAYING) { selfPaused = false; resumeTries = 0; }
      // Paused while the song is still going and it wasn't us: power saving stopped the
      // picture. Put it back next to the audio. Bounded, so a video that genuinely
      // refuses to run doesn't get poked forever.
      if (s === YT.PlayerState.PAUSED && !selfPaused && karaOn && engine.playing && resumeTries < 20) {
        resumeTries++;
        try { player.seekTo(engine.currentTime, true); player.playVideo(); } catch (_) {}
      }
      // A song with no stems yet is just the original playing while it's prepared, so
      // give it its sound back -- it only started muted to get past autoplay.
      if (s === YT.PlayerState.PLAYING && !karaOn && brief && brief.status !== "done") {
        try { player.unMute(); applyYtVolume(); } catch (_) {}
      }
      if (s === YT.PlayerState.ENDED) onEnded();
      if (s === YT.PlayerState.PLAYING) ended = false;
      if (!karaOn || !engine.buffers) return;
      // A pause that arrives while the window is hidden is the browser suspending
      // the video, not the singer stopping the song -- keep the stems running.
      if (document.hidden && s !== YT.PlayerState.PLAYING) return;
      // Mid-start the embed reports every state but PLAYING; that's not a pause.
      if (pendingAutoplay && s !== YT.PlayerState.PLAYING) return;
      if (s === YT.PlayerState.PLAYING) engine.play(player.getCurrentTime());
      else engine.pause();
      updatePP();
    }

    const isPlaying = () => audioOnly ? engine.playing : (playerOk && player.getPlayerState && player.getPlayerState() === 1);
    // In karaoke mode the stems are the audio, so they are what "now" means --
    // normally they track the video anyway, and when the video is suspended or
    // never started, the clock, the seek bar and the party lyric feed follow the
    // sound instead of freezing on a stopped video.
    const curTime = () => (audioOnly || (karaOn && engine.buffers && engine.playing))
      ? engine.currentTime
      : (playerOk ? player.getCurrentTime() || 0 : 0);

    /** The desktop WebView refuses to start the embed on its own -- not an autoplay
        flag or a dropped command, both of which are ruled out: the API answers
        getDuration() fine, and autoplay=1 rides in the iframe URL. It simply wants a
        real tap before any video plays, and a tap on the app's own play button has
        always worked.

        So borrow the next tap. The stems are already playing by now, so the singer
        is mid-song; their next touch anywhere -- the mixer, the queue, the video
        itself -- brings the picture in, without a second "press play" step. Capture
        phase so it counts even if something else handles the event, and it stops as
        soon as the video reports playing. */
    onStartGesture = () => {
      if (!pendingAutoplay || !playerOk || audioOnly) return;
      try { player.mute(); player.playVideo(); } catch (_) {}
    };
    ["pointerdown", "touchstart", "keydown"].forEach((ev) => document.addEventListener(ev, onStartGesture, true));

    /** Coming back to the app: the video was suspended while we were away, so put
        it back where the audio actually is instead of letting a paused video drag
        the music down (or resume from a stale position). */
    onVisible = () => {
      if (document.hidden || !karaOn || audioOnly || !playerOk || !engine.buffers || !engine.playing) return;
      try { player.seekTo(engine.currentTime, true); player.playVideo(); } catch (_) {}
    };
    document.addEventListener("visibilitychange", onVisible);
    const durTime = () => audioOnly ? engine.duration : (playerOk ? player.getDuration() || 0 : engine.duration);
    // What the singer means by "playing": in karaoke mode that's the stems they can
    // hear, not the muted video. The two can differ while the embed is still starting
    // or was suspended, and the transport has to follow the sound.
    const songRunning = () => (karaOn && engine.buffers ? engine.playing : isPlaying());
    function updatePP() { $("#ppBtn").textContent = songRunning() ? "❚❚" : "▶"; }
    function updateDur() { $("#tDur").textContent = fmtDur(durTime()); }
    function togglePlay() {
      // Touching the transport ends the "still starting up" state -- otherwise, with
      // the stems leading a video that never started, the sync tick stays parked and
      // pressing pause wouldn't stop the music.
      pendingAutoplay = false;
      if (audioOnly) { if (!engine.buffers) return; if (engine.playing) engine.pause(); else { ended = false; engine.play(engine.currentTime >= engine.duration - 0.2 ? 0 : undefined); } }
      else if (playerOk) {
        if (songRunning()) { selfPaused = true; try { player.pauseVideo(); } catch (_) {} if (karaOn) engine.pause(); }
        else { selfPaused = false; try { player.playVideo(); } catch (_) {} if (karaOn && engine.buffers) engine.play(player.getCurrentTime()); }
      }
      updatePP();
    }
    function seekTo(t) {
      t = clamp(t, 0, durTime());
      if (audioOnly) engine.seek(t); else if (playerOk) { player.seekTo(t, true); if (karaOn) engine.seek(t); }
    }
    $("#ppBtn").onclick = togglePlay;
    $("#nextBtn").onclick = () => playNext(false);
    // Clicking the song that's already on screen in the queue still means "sing
    // this now", so start it rather than doing nothing. Never toggles: a click on
    // an already-playing song must not pause it.
    window.__kara.ensurePlaying = () => { if (!isPlaying()) togglePlay(); };
    const seekEl = $("#seek");
    seekEl.oninput = () => { seeking = true; $("#tCur").textContent = fmtDur(seekEl.value / 1000 * durTime()); };
    seekEl.onchange = () => { seeking = false; seekTo(seekEl.value / 1000 * durTime()); };
    uiTimer = setInterval(() => {
      if (seeking) return;
      const d = durTime(); if (!d) return;
      $("#tCur").textContent = fmtDur(curTime()); seekEl.value = Math.round(curTime() / d * 1000); updatePP();
    }, 250);
    syncTimer = setInterval(() => {
      if (!karaOn || audioOnly || !playerOk || !engine.buffers) return;
      // Belt and braces with controls:0 -- while karaoke is on the video stays
      // silent no matter what got it unmuted, so the original vocals can never
      // play over the stems.
      try { if (player.isMuted && !player.isMuted()) player.mute(); } catch (_) {}
      // Switching to another app hides this window, and the browser suspends the
      // YouTube video on its own -- which used to read as "not playing" here and
      // pause the stems, killing the music the moment you looked at anything else.
      // While hidden the engine is the clock; onVisible() puts the video back.
      if (document.hidden) return;
      // Same while the embed is still being coaxed into starting: the stems lead,
      // so "video not playing" here is not the singer pausing.
      if (pendingAutoplay) return;
      const playing = isPlaying();
      if (playing && !engine.playing) engine.play(player.getCurrentTime());
      else if (!playing && engine.playing) engine.pause();
      else if (playing && Math.abs(engine.currentTime - player.getCurrentTime()) > (engine.shifter ? 0.4 : 0.25)) engine.play(player.getCurrentTime());
    }, 400);

    /* ---- karaoke on/off ---- */
    function applyVideoRate() { if (playerOk) { try { player.setPlaybackRate(karaOn ? engine.tempo : 1); } catch (_) {} } }
    // YouTube can only be turned down, not up: apply the attenuating half of the correction.
    function applyYtVolume() { if (playerOk) { try { player.setVolume(clamp(Math.round(100 * Math.min(1, engine.normGain)), 5, 100)); } catch (_) {} } }
    async function ensureLoudness() {
      if (engine.lufs != null) return;
      if (brief && brief.lufs != null) { engine.setLoudness(brief.lufs); applyYtVolume(); renderNormRow(); return; }
      if (!brief || brief.status !== "done") return;
      try {
        const d = await api.get(`/api/kara/loudness/${brief.job_id}`);
        if (!alive()) return;
        if (d.lufs != null) { brief.lufs = d.lufs; engine.setLoudness(d.lufs); applyYtVolume(); renderNormRow(); }
      } catch (_) {}
    }
    function renderNormRow() {
      const el = $("#normRow"); if (!el) return;
      const db = engine.normDb;
      $("#normVal", el).textContent = engine.lufs == null ? "กำลังวัด…" : (engine.normOn ? `${db >= 0 ? "+" : ""}${db.toFixed(1)} dB` : "ปิด");
      $("#normSwitch", el).classList.toggle("on", engine.normOn);
      $("#normHint", el).textContent = engine.lufs == null ? "" : `เพลงนี้วัดได้ ${engine.lufs.toFixed(1)} LUFS → ปรับให้อยู่ที่ ${KaraEngine.TARGET_LUFS} LUFS เท่ากันทุกเพลง`;
    }
    // Badge on the video = vocal on/off switch inside karaoke mode (the instrumental,
    // key/tempo, loudness and lyrics all stay; only the singer's voice toggles).
    let lastVocal = 1;
    // Karaoke On = singer's voice removed (you sing); Off = voice audible. Active choice is
    // coloured (On blue / Off red), the other one grey. Same control on the video and the bar.
    function drawKaraTag() {
      const karaokeOn = engine.vocal <= 0.01;
      for (const el of [$("#karaTag"), $("#voiceBtn")]) {
        if (!el) continue;
        el.hidden = !(engine.buffers && karaOn);
        el.querySelector('[data-v="on"]').classList.toggle("active", karaokeOn);
        el.querySelector('[data-v="off"]').classList.toggle("active", !karaokeOn);
      }
    }
    function setKaraoke(on) {
      if (!engine.buffers) return;
      if (on) { if (engine.vocal > 0.01) lastVocal = engine.vocal; setVocalLevel(0); }
      else setVocalLevel(lastVocal || 1);
    }
    function toggleVocal() { setKaraoke(engine.vocal > 0.01); }
    function setVocalLevel(v) {
      engine.setVocal(v); prefs.vocal = v;
      const vr = $("#vocalRange"); if (vr) { vr.value = Math.round(v * 100); $("#vocalPct").textContent = `${Math.round(v * 100)}%`; markPreset(); }
      drawKaraTag();
    }
    async function setKara(on) {
      if (on && !engine.buffers) return;
      karaOn = on;
      drawKaraTag();
      if (playerOk) {
        if (on) { player.mute(); applyVideoRate(); if (isPlaying()) engine.play(player.getCurrentTime()); }
        else { engine.pause(); player.unMute(); applyVideoRate(); applyYtVolume(); }
      } else if (audioOnly && !on) engine.pause();
      renderPanel();
    }
    for (const el of [$("#karaTag"), $("#voiceBtn")]) {
      el.addEventListener("click", (e) => {
        const b = e.target.closest("button[data-v]"); if (!b) return;
        e.preventDefault(); e.stopPropagation();
        setKaraoke(b.dataset.v === "on");
      });
    }

    /* ---- panel ---- */
    function renderPanel() {
      const b = brief;
      const tooLong = !!(card.duration && card.duration > maxDuration);
      if (!b || b.status === "error" || b.status === "cancelled" || b.status === "unavailable") {
        panel.innerHTML = `
          <h3>อยากร้องเพลงนี้ไหม?</h3>
          <p class="hint">กดปุ่มด้านล่าง เครื่องของคุณจะแยกเสียงนักร้องออกให้ เหลือแค่ดนตรี ใช้เวลาประมาณ 1–3 นาที (ขึ้นกับความแรงของเครื่อง) ระหว่างรอจะไปหาเพลงอื่นต่อก็ได้ เสร็จแล้วจะแจ้งเตือน</p>
          ${b && b.status === "error" ? `<div class="error-box">ครั้งก่อนไม่สำเร็จ: ${esc(b.error_detail || b.error || "")}<br>ลองอีกครั้งได้เลย${/อัปเดตตัวโหลด/.test(b.error_detail || "") ? ` · <a href="#/license">ไปหน้าอัปเดตตัวโหลด YouTube →</a>` : ""}</div><br>` : ""}
          ${tooLong ? `<div class="error-box">เพลงนี้ยาว ${fmtDur(card.duration)} เกินกำหนด ${Math.round(maxDuration / 60)} นาที — เลือกคลิปเพลงเดี่ยวแทนคลิปรวมเพลงนะ</div>` : `<button class="bigbtn" id="prepBtn">🎤 ทำเป็นคาราโอเกะ</button>`}`;
        if (!tooLong) $("#prepBtn").onclick = prepare;
        $("#micPanel").hidden = true; $("#lyricsPanel").hidden = true;
        return;
      }
      if (ACTIVE.has(b.status)) {
        const pct = Math.round((b.progress || 0) * 100);
        const indet = !/\d+%/.test(b.stage || "");
        panel.innerHTML = `
          <h3>⏳ กำลังเตรียมคาราโอเกะ…</h3>
          <p class="hint">ฟังต้นฉบับไปก่อนได้เลย พอเสร็จปุ่มจะเปลี่ยนเป็นสวิตช์เปิดโหมดคาราโอเกะ</p>
          <div class="progress ${indet ? "indeterminate" : ""}"><div style="width:${pct}%"></div></div>
          <div class="stage"><b>${esc(stageTh(b.stage))}</b><span>${indet ? "" : pct + "%"}</span></div>`;
        $("#micPanel").hidden = true;
        return;
      }
      if (b.status === "done") {
        const loaded = !!engine.buffers;
        const vp = Math.round(engine.vocal * 100), mp = Math.round(engine.music * 100);
        const tp = Math.round(engine.tempo * 100);
        const tempoUI = `<div class="stepper"><button id="tempoDown" title="ช้าลง 5%">−</button><input type="range" id="tempoRange" min="70" max="130" step="5" value="${tp}" /><button id="tempoUp" title="เร็วขึ้น 5%">+</button><button id="tempoReset" class="mini" title="ความเร็วปกติ">100</button></div>`;
        panel.innerHTML = `
          <div class="toggle-row">
            <div class="lbl">โหมดคาราโอเกะ <small>${loaded ? (karaOn ? "เปิดอยู่ — เสียงนักร้องถูกตัดออก" : "ปิดอยู่ — ได้ยินต้นฉบับ") : "กำลังโหลดเสียง…"}</small></div>
            <button class="switch ${karaOn ? "on" : ""}" id="karaSwitch" ${loaded ? "" : "disabled"} aria-label="เปิด/ปิดคาราโอเกะ"></button>
          </div>
          <div class="controls" ${karaOn ? "" : "hidden"}>
            <div class="vocal">
              <div class="lbl"><span>🎤 เสียงนักร้อง</span><b id="vocalPct">${vp}%</b></div>
              <input type="range" id="vocalRange" min="0" max="100" value="${vp}" />
              <div class="presets">
                <button data-v="0">ร้องเอง (0%)</button>
                <button data-v="0.3">ไกด์เบา ๆ (30%)</button>
                <button data-v="0.6">ฝึกร้อง (60%)</button>
                <button data-v="1">ต้นฉบับ (100%)</button>
              </div>
            </div>
            <div class="music-vol">
              <div class="lbl"><span>🎶 เสียงดนตรี</span><span id="musicPct">${mp}%</span></div>
              <input type="range" id="musicRange" min="0" max="100" value="${mp}" />
            </div>
            <div class="row2">
              <div class="ctl">
                <div class="lbl"><span>🎹 คีย์เพลง</span><b id="pitchVal">${engine.pitch > 0 ? "+" : ""}${engine.pitch}</b></div>
                <div class="stepper"><button id="pitchDown" title="ลดคีย์ ( [ )">−</button><input type="range" id="pitchRange" min="-6" max="6" value="${engine.pitch}" /><button id="pitchUp" title="เพิ่มคีย์ ( ] )">+</button><button id="pitchReset" class="mini" title="กลับคีย์เดิม">0</button></div>
              </div>
              <div class="ctl">
                <div class="lbl"><span>⏱ ความเร็ว (เทมโป้)</span><b id="tempoVal">${tp}%</b></div>
                ${tempoUI}
              </div>
            </div>
            ${engine.useShift ? `<p class="hint tiny">กำลังใช้ตัวปรับคีย์/ความเร็ว — คุณภาพเสียงลดลงเล็กน้อย ตั้งคีย์ 0 และความเร็วปกติเพื่อกลับเป็นเสียงเต็ม</p>` : ""}
          </div>
          <div class="norm-row" id="normRow">
            <div class="lbl">🔊 ปรับความดังให้เท่ากันทุกเพลง <b id="normVal"></b><small id="normHint"></small></div>
            <button class="switch sm ${engine.normOn ? "on" : ""}" id="normSwitch" aria-label="เปิด/ปิดปรับความดัง"></button>
          </div>
          ${b.bpm || b.key ? `<p class="hint" style="margin:12px 0 0">${b.bpm ? `จังหวะ ${b.bpm} BPM` : ""}${b.key ? ` · คีย์ ${esc(b.key)} ${esc(b.scale || "")}` : ""}</p>` : ""}
          <p class="hint tiny" style="margin:10px 0 0"><span class="kbd">Space</span> เล่น/หยุด · <span class="kbd">K</span> คาราโอเกะ · <span class="kbd">V</span> เสียงนักร้อง · <span class="kbd">←</span><span class="kbd">→</span> ±5 วิ · <span class="kbd">[</span><span class="kbd">]</span> คีย์ · <span class="kbd">-</span><span class="kbd">=</span> ความเร็ว · <span class="kbd">N</span> เพลงถัดไป · <span class="kbd">M</span> ไมค์</p>`;
        $("#karaSwitch").onclick = () => setKara(!karaOn);
        $("#normSwitch").onclick = () => { engine.setNorm(!engine.normOn); prefs.norm = engine.normOn; localStorage.setItem("kara.norm", engine.normOn ? "1" : "0"); applyYtVolume(); renderNormRow(); };
        renderNormRow(); ensureLoudness();
        const vr = $("#vocalRange");
        if (vr) {
          const setV = (v) => setVocalLevel(v);
          vr.oninput = () => setV(vr.value / 100);
          panel.querySelectorAll(".presets button").forEach((btn) => btn.onclick = () => setV(+btn.dataset.v));
          const mr = $("#musicRange");
          mr.oninput = () => { engine.setMusic(mr.value / 100); prefs.music = engine.music; $("#musicPct").textContent = `${mr.value}%`; };
          const pr = $("#pitchRange");
          const setP = (p) => { engine.setPitch(p); prefs.pitch = engine.pitch; pr.value = engine.pitch; $("#pitchVal").textContent = (engine.pitch > 0 ? "+" : "") + engine.pitch; refreshShiftNote(); };
          pr.oninput = () => setP(+pr.value);
          $("#pitchDown").onclick = () => setP(engine.pitch - 1);
          $("#pitchUp").onclick = () => setP(engine.pitch + 1);
          $("#pitchReset").onclick = () => setP(0);
          const tr = $("#tempoRange");
          const setT = (t) => { t = clamp(Math.round(t * 20) / 20, 0.7, 1.3); engine.setTempo(t); prefs.tempo = engine.tempo; tr.value = Math.round(t * 100); $("#tempoVal").textContent = `${Math.round(t * 100)}%`; applyVideoRate(); refreshShiftNote(); };
          tr.oninput = () => setT(tr.value / 100);
          $("#tempoDown").onclick = () => setT(engine.tempo - 0.05);
          $("#tempoUp").onclick = () => setT(engine.tempo + 0.05);
          $("#tempoReset").onclick = () => setT(1);
          markPreset();
        }
        renderMicPanel();
        renderLyricsPanel(); loadLyrics(); loadMelody();
      }
    }
    function refreshShiftNote() { clearTimeout(shiftNoteTimer); shiftNoteTimer = setTimeout(renderPanel, 700); }
    function markPreset() { panel.querySelectorAll(".presets button").forEach((btn) => btn.classList.toggle("active", Math.abs(+btn.dataset.v - engine.vocal) < 0.01)); }

    /* ---- lyrics ---- */
    async function loadLyrics() {
      if (!brief || brief.status !== "done" || lyricsSearched) return;
      lyricsSearched = true;
      try {
        const d = await api.get(`/api/kara/lyrics/${brief.job_id}`);
        if (!alive()) return;
        lyrics = d.lyrics; lyricIdx = -2;
      } catch (_) { lyrics = null; }
      renderLyricsPanel(); applyLyricPos(); tickLyrics();
      scheduleAsrPoll();
    }
    let asrPollTimer = null, asrPolls = 0;
    function scheduleAsrPoll() {
      clearTimeout(asrPollTimer);
      const pending = lyrics ? (lyrics.asr === "pending" || lyrics.asr === "available") : (lyricsSearched && asrPolls < 3);
      if (!pending || asrPolls > 48) return;
      asrPollTimer = setTimeout(async () => {
        asrPolls++;
        try {
          const d = await api.get(`/api/kara/lyrics/${brief.job_id}`);
          if (!alive()) return;
          const was = lyrics && lyrics.align && lyrics.align.method;
          lyrics = d.lyrics;
          const now = lyrics && lyrics.align && lyrics.align.method;
          if (now !== was) { lyricIdx = -2; renderLyricsPanel(); applyLyricPos(); tickLyrics(); if (now === "asr" || now === "asr-direct") toast("🎙️ จับจังหวะเนื้อร้องจากเสียงร้องจริงแล้ว", "ok"); }
          else if (lyrics && lyrics.asr !== "pending") renderLyricsPanel();
        } catch (_) {}
        scheduleAsrPoll();
      }, 5000);
    }
    function applyLyricPos() {
      const ov = $("#lyricOverlay"), below = $("#lyricBelow"), wrap = $("#playerWrap");
      if (!ov) return;
      if (prefs.lyricsPos === "below") { below.appendChild(ov); below.hidden = !(lyrics && prefs.lyricsOn && lyrics.lines && lyrics.lines.length); }
      else { wrap.appendChild(ov); below.hidden = true; }
      ov.classList.toggle("below", prefs.lyricsPos === "below");
    }
    function lyricTime() { return curTime() - (lyrics ? lyrics.offset || 0 : 0); }
    function tickLyrics() {
      const ov = $("#lyricOverlay"); if (!ov) return;
      if (!lyrics || !prefs.lyricsOn || !lyrics.lines || !lyrics.lines.length) { ov.hidden = true; $("#lyricBelow").hidden = true; return; }
      ov.hidden = false; if (prefs.lyricsPos === "below") $("#lyricBelow").hidden = false;
      const t = lyricTime(); const L = lyrics.lines;
      // Fade in 3 s before the first line and out 8 s after the last; nothing on screen in between songs' silence.
      const PRE = 3, POST = 8;
      const visible = t >= L[0].t - PRE && t <= L[L.length - 1].t + POST;
      ov.classList.toggle("show", visible);
      let i = -1;
      for (let k = 0; k < L.length; k++) { if (L[k].t <= t) i = k; else break; }
      if (i === lyricIdx) return;
      lyricIdx = i;
      const txt = (k) => (k >= 0 && k < L.length ? L[k].text : "");
      $("#lyCur").textContent = i < 0 ? "♪ " + txt(0) : txt(i) || "♪";
      $("#lyNext").textContent = i < 0 ? txt(1) : txt(i + 1);
      $("#lyCur").classList.remove("pop"); void $("#lyCur").offsetWidth; $("#lyCur").classList.add("pop");
    }
    lyricTimer = setInterval(tickLyrics, 100);
    async function saveLyrics(body) {
      try {
        const d = await api.post(`/api/kara/lyrics/${brief.job_id}`, body);
        if (!alive()) return;
        lyrics = d.lyrics; lyricIdx = -2; renderLyricsPanel(); tickLyrics();
      } catch (e) { toast(`บันทึกเนื้อเพลงไม่ได้: ${esc(e.message)}`, "err"); }
    }
    function renderLyricsPanel() {
      const lp = $("#lyricsPanel"); if (!lp) return;
      if (!brief || brief.status !== "done") { lp.hidden = true; return; }
      lp.hidden = false;
      const has = !!(lyrics && ((lyrics.lines && lyrics.lines.length) || lyrics.plain));
      const synced = !!(lyrics && lyrics.lines && lyrics.lines.length);
      const off = lyrics ? (lyrics.offset || 0) : 0;
      const src = lyrics ? (lyrics.source === "manual" ? "พิมพ์เอง" : lyrics.source === "youtube" ? "YouTube auto-caption (AI ฟังเอง อาจมีคำผิด)" : `LRCLIB · ${esc(lyrics.track)}${lyrics.artist ? " – " + esc(lyrics.artist) : ""}`) : "";
      const al = lyrics && lyrics.align;
      const alignNote = al ? (al.method === "asr" ? `🎙️ จับจังหวะจากเสียงร้องจริง (AI ฟัง) ${al.anchors} จุด` : al.method === "asr-direct" ? "🎙️ เนื้อร้องจาก AI ฟังเสียงร้อง (อาจมีคำผิด)" : al.method === "captions" ? `จับจังหวะจาก caption ${al.anchors} จุด` : al.method === "envelope" ? `จับจังหวะจากรูปแบบเสียงร้อง (เลื่อน ${al.shift >= 0 ? "+" : ""}${al.shift} วิ)` : al.method === "captions-direct" ? "เวลาจาก caption" : "") + (al.snapped ? ` · ล็อกเข้าเสียงร้องจริง ${al.snapped}/${lyrics.lines.length} บรรทัด` : "") + (lyrics.asr === "pending" ? " · ⏳ AI กำลังฟังเสียงร้องเพื่อจับจังหวะให้แม่นขึ้น…" : "") : (lyrics && lyrics.asr === "pending" ? "⏳ AI กำลังฟังเสียงร้อง…" : "");
      lp.innerHTML = `
        <div class="toggle-row">
          <div class="lbl">📝 เนื้อร้อง <small>${!lyricsSearched ? "กำลังค้นหาเนื้อเพลง…" : has ? (synced ? `พร้อมเวลา · ${src}${alignNote ? "<br>" + alignNote : ""}` : `ไม่มีเวลา (แสดงเป็นแผ่น) · ${src}`) : "ไม่พบเนื้อเพลงอัตโนมัติ — ค้นหาหรือวางเองได้"}</small></div>
          <button class="switch sm ${prefs.lyricsOn && has ? "on" : ""}" id="lyricsSwitch" ${has ? "" : "disabled"} aria-label="แสดง/ซ่อนเนื้อร้อง"></button>
        </div>
        ${synced ? `<div class="ly-tools">
          <span class="lbl-sm">ตำแหน่ง</span>
          <div class="seg sm" id="lyPos"><button data-pos="over" class="${prefs.lyricsPos === "over" ? "active" : ""}">บนวิดีโอ</button><button data-pos="below" class="${prefs.lyricsPos === "below" ? "active" : ""}">ใต้วิดีโอ</button></div>
          <span class="spacer"></span>
          <span class="lbl-sm">จังหวะเนื้อร้อง</span>
          <button class="act" id="lyEarly" title="เนื้อร้องขึ้นช้าไป → กดให้ขึ้นเร็วขึ้น">◀ เร็วขึ้น 0.5 วิ</button>
          <b id="lyOff">${off >= 0 ? "+" : ""}${off.toFixed(1)} วิ</b>
          <button class="act" id="lyLate" title="เนื้อร้องขึ้นเร็วไป → กดให้ขึ้นช้าลง">ช้าลง 0.5 วิ ▶</button>
          ${lyrics.auto_offset != null ? `<button class="act mini" id="lyAuto" title="กลับไปใช้ค่าที่ระบบหาให้">รีเซ็ต</button>` : ""}
          <span class="spacer"></span>
          <button class="act" id="lyChange">🔍 เปลี่ยนเนื้อเพลง</button>
          ${lyrics.source !== "youtube" ? `<button class="act" id="lyYt" title="ใช้ caption จาก YouTube แทน (จับเวลาตรงคลิป แต่เป็น AI ฟังเอง)">📺 ใช้ caption YouTube</button>` : ""}
          <button class="act" id="lyManual">✏️ วางเอง</button>
        </div>` : `<div class="ly-tools"><button class="act" id="lyChange">🔍 ค้นหาเนื้อเพลง</button><button class="act" id="lyYt">📺 ใช้ caption YouTube</button><button class="act" id="lyManual">✏️ วางเอง</button>${has ? `<button class="act" id="lyClear">ไม่ใช้เนื้อเพลง</button>` : ""}</div>`}
        ${has && !synced ? `<pre class="ly-sheet">${esc(lyrics.plain)}</pre>` : ""}
        <div id="lyTool" hidden></div>`;
      const sw = $("#lyricsSwitch");
      sw.onclick = () => { prefs.lyricsOn = !prefs.lyricsOn; localStorage.setItem("kara.lyrics", prefs.lyricsOn ? "1" : "0"); sw.classList.toggle("on", prefs.lyricsOn); lyricIdx = -2; tickLyrics(); };
      lp.querySelectorAll("#lyPos button").forEach((b) => b.onclick = () => { prefs.lyricsPos = b.dataset.pos; localStorage.setItem("kara.lyricsPos", prefs.lyricsPos); lp.querySelectorAll("#lyPos button").forEach((x) => x.classList.toggle("active", x === b)); applyLyricPos(); });
      applyLyricPos();
      const nudge = (d) => saveLyrics({ offset: (lyrics.offset || 0) + d });
      if ($("#lyEarly")) $("#lyEarly").onclick = () => nudge(-0.5);
      if ($("#lyLate")) $("#lyLate").onclick = () => nudge(+0.5);
      if ($("#lyAuto")) $("#lyAuto").onclick = () => saveLyrics({ offset: lyrics.auto_offset });
      if ($("#lyClear")) $("#lyClear").onclick = () => saveLyrics({ clear: true });
      $("#lyChange").onclick = () => openLyricSearch();
      if ($("#lyYt")) $("#lyYt").onclick = async () => { toast("📺 กำลังดึง caption จาก YouTube…"); await saveLyrics({ youtube: true }); };
      $("#lyManual").onclick = () => openLyricManual();
    }
    async function openLyricSearch(q) {
      const box = $("#lyTool"); box.hidden = false;
      box.innerHTML = `<form class="side-search" id="lyForm"><input id="lyQ" type="search" placeholder="ชื่อเพลง ศิลปิน" value="${esc(q || "")}" /><button type="submit">ค้นหา</button></form><div class="spinner"></div>`;
      $("#lyForm").onsubmit = (e) => { e.preventDefault(); openLyricSearch($("#lyQ").value.trim()); };
      try {
        const d = await api.get(`/api/kara/lyrics/${brief.job_id}/search?q=${encodeURIComponent(q || "")}`);
        if (!alive()) return;
        if (!q) $("#lyQ").value = d.query || "";
        const list = d.results.map((r) => `<button type="button" class="ly-cand ${r.synced ? "" : "unsynced"}" data-id="${r.id}"><b>${esc(r.track)}</b> – ${esc(r.artist)} <small>${r.album ? esc(r.album) + " · " : ""}${fmtDur(r.duration)} · ${r.synced ? "มีเวลา ✓" : "ไม่มีเวลา"}</small></button>`).join("");
        box.querySelector(".spinner").outerHTML = list ? `<div class="ly-cands">${list}</div>` : `<p class="hint muted">ไม่พบใน LRCLIB ลองพิมพ์ชื่อเพลงสั้น ๆ หรือ “วางเอง”</p>`;
        box.querySelectorAll(".ly-cand").forEach((b) => b.onclick = async () => { box.hidden = true; await saveLyrics({ lrclib_id: +b.dataset.id }); toast("📝 เปลี่ยนเนื้อเพลงแล้ว ระบบจับจังหวะให้ใหม่", "ok"); });
      } catch (e) { box.innerHTML = `<p class="hint muted">${esc(e.message)}</p>`; }
    }
    function openLyricManual() {
      const box = $("#lyTool"); box.hidden = false;
      box.innerHTML = `<p class="hint tiny">วางเนื้อเพลงแบบ LRC (มี [00:12.30] หน้าบรรทัด จะได้เลื่อนตามเพลง) หรือข้อความธรรมดาก็ได้ (แสดงเป็นแผ่น)</p>
        <textarea id="lyText" rows="8" placeholder="[00:06.26] ไม่รู้ว่าเธอเป็นใคร ไม่รู้ว่าฉันเป็นใคร&#10;[00:13.30] ...">${lyrics && lyrics.lines && lyrics.lines.length ? lyrics.lines.map((l) => { const t = Math.max(0, l.t + (lyrics.offset || 0)); return `[${String(Math.floor(t / 60)).padStart(2, "0")}:${(t % 60).toFixed(2).padStart(5, "0")}] ${l.text}`; }).join("\n") : (lyrics && lyrics.plain) || ""}</textarea>
        <div class="ly-tools"><button class="act" id="lySave">💾 บันทึก</button><button class="act" id="lyCancel">ยกเลิก</button></div>`;
      $("#lySave").onclick = async () => { const t = $("#lyText").value.trim(); if (!t) return; box.hidden = true; await saveLyrics({ lrc: t }); toast("💾 บันทึกเนื้อร้องที่แก้แล้ว (เก็บตามที่พิมพ์ ไม่จับจังหวะซ้ำ)", "ok"); };
      $("#lyCancel").onclick = () => { box.hidden = true; };
    }

    /* ---- melody / note strip / score / pitch assist ---- */
    let melody = null, melodyPollTimer = null, melodyPolls = 0;
    const pitchTrail = [];  // [{t, midi}] user's pitch (song time)
    const score = { hit: 0, total: 0, streak: 0, best: 0 };
    let stripRaf = null, lastPitch = null;
    async function loadMelody() {
      if (!brief || brief.status !== "done" || melody) return;
      try {
        const d = await api.get(`/api/kara/melody/${brief.job_id}`);
        if (!alive()) return;
        if (d.status === "done") {
          melody = { f0: Float32Array.from(d.f0), hop: d.hop };
          mic.setMelody(melody.f0, melody.hop);
          renderMicPanel(); updateStrip();
        } else if (d.status === "pending" && melodyPolls++ < 40) { clearTimeout(melodyPollTimer); melodyPollTimer = setTimeout(loadMelody, 5000); }
      } catch (_) {}
    }
    function melodyMidiAt(t) {
      if (!melody) return 0;
      const i = Math.round(t / melody.hop); let f = 0;
      for (let k = 0; k <= 4 && !f; k++) { f = melody.f0[i - k] || 0; if (!f) f = melody.f0[i + k] || 0; }
      return f ? 69 + 12 * Math.log2(f / 440) + engine.pitch : 0;
    }
    mic.onPitch = (p) => {
      lastPitch = p;
      if (p.f0 > 0 && p.clarity > 0.6 && p.t >= 0) {
        let m = 69 + 12 * Math.log2(p.f0 / 440);
        const tgt = melodyMidiAt(p.t);
        if (tgt) { while (m - tgt > 6) m -= 12; while (tgt - m > 6) m += 12; }
        pitchTrail.push({ t: p.t, midi: m });
        if (pitchTrail.length > 400) pitchTrail.shift();
        if (tgt && isPlaying()) {
          score.total++;
          if (Math.abs(m - tgt) <= 0.5) { score.hit++; score.streak++; score.best = Math.max(score.best, score.streak); } else score.streak = 0;
        }
      }
    };
    function updateStrip() {
      const strip = $("#noteStrip"); if (!strip) return;
      const show = prefs.noteStrip && mic.enabled && !!melody;
      strip.hidden = !show;
      if (show && !stripRaf) stripRaf = requestAnimationFrame(drawStrip);
      if (!show && stripRaf) { cancelAnimationFrame(stripRaf); stripRaf = null; }
    }
    function drawStrip() {
      stripRaf = null;
      const strip = $("#noteStrip"); if (!strip || strip.hidden) return;
      const cv = $("#noteCanvas"); const W = cv.clientWidth, H = cv.clientHeight;
      if (cv.width !== W * devicePixelRatio || cv.height !== H * devicePixelRatio) { cv.width = W * devicePixelRatio; cv.height = H * devicePixelRatio; }
      const g = cv.getContext("2d"); g.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
      g.clearRect(0, 0, W, H);
      const now = curTime(), past = 1.5, fut = 3.5, span = past + fut;
      const xOf = (t) => ((t - (now - past)) / span) * W;
      // pitch range: centre on the median of the target in view
      const mids = [];
      for (let t = now - past; t < now + fut; t += 0.05) { const m = melodyMidiAt(t); if (m) mids.push(m); }
      mids.sort((a, b) => a - b);
      const centre = mids.length ? mids[mids.length >> 1] : 60;
      const lo = centre - 9, hi = centre + 9;
      const yOf = (m) => H - ((m - lo) / (hi - lo)) * H;
      // lanes
      g.strokeStyle = "rgba(255,255,255,.06)"; g.lineWidth = 1;
      for (let m = Math.ceil(lo); m <= hi; m++) { g.beginPath(); g.moveTo(0, yOf(m)); g.lineTo(W, yOf(m)); g.stroke(); }
      // target melody as bars
      g.fillStyle = "rgba(120,170,255,.85)";
      let segStart = null, segMidi = 0;
      for (let t = now - past; t <= now + fut + 0.05; t += melody.hop) {
        const m = melodyMidiAt(t), rm = m ? Math.round(m * 2) / 2 : 0;
        if (rm && segStart == null) { segStart = t; segMidi = rm; }
        else if ((!rm || Math.abs(rm - segMidi) > 0.25 || t > now + fut) && segStart != null) {
          g.fillRect(xOf(segStart), yOf(segMidi) - 5, Math.max(2, xOf(t) - xOf(segStart)), 10);
          segStart = rm ? t : null; segMidi = rm;
        }
      }
      // user's pitch trail
      g.fillStyle = "#ffe16a";
      for (const p of pitchTrail) { if (p.t < now - past || p.t > now) continue; const x = xOf(p.t), y = yOf(p.midi); g.beginPath(); g.arc(x, y, 3, 0, Math.PI * 2); g.fill(); }
      // now line
      g.strokeStyle = "rgba(255,61,90,.9)"; g.lineWidth = 2; g.beginPath(); g.moveTo(xOf(now), 0); g.lineTo(xOf(now), H); g.stroke();
      // score
      const pct = score.total ? Math.round(100 * score.hit / score.total) : 0;
      $("#scoreBox").innerHTML = `<b>${pct}%</b> ตรงโน้ต <small>· ต่อเนื่องสูงสุด ${score.best}</small>${lastPitch && lastPitch.assist ? ` <span class="as">🎯 ช่วยร้อง</span>` : ""}`;
      stripRaf = requestAnimationFrame(drawStrip);
    }
    // keep the worklet's clock + key shift in sync with playback
    const micClock = setInterval(() => { if (mic.enabled) { mic.setTime(curTime()); mic.setShift(engine.pitch); } }, 200);
    // party: guests' phones follow the lyrics from this position
    const posClock = setInterval(() => { if (party.on) fetch("/api/kara/party/pos", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ t: curTime() - (lyrics ? lyrics.offset || 0 : 0), playing: isPlaying(), video_id: vid }) }).catch(() => {}); }, 1000);

    /* ---- mic panel ---- */
    function renderMicPanel() {
      const mp = $("#micPanel"); mp.hidden = false;
      mp.innerHTML = `
        <div class="toggle-row">
          <div class="lbl">🎙️ ไมโครโฟน <small>${mic.enabled ? "เปิดอยู่ — ร้องผ่านลำโพงได้เลย" : "ร้องผ่านเครื่อง พร้อมเอคโค่แบบคาราโอเกะ"}</small></div>
          <button class="switch ${mic.enabled ? "on" : ""}" id="micSwitch" aria-label="เปิด/ปิดไมค์"></button>
        </div>
        <div class="controls" ${mic.enabled ? "" : "hidden"}>
          <div class="row2">
            <div class="ctl"><div class="lbl"><span>ระดับไมค์</span><span id="micVol">${Math.round(mic.volume * 100)}%</span></div><input type="range" id="micRange" min="0" max="100" value="${Math.round(mic.volume * 100)}" /></div>
            <div class="ctl"><div class="lbl"><span>เอคโค่</span><span id="echoVal">${Math.round(mic.echo * 100)}%</span></div><input type="range" id="echoRange" min="0" max="100" value="${Math.round(mic.echo * 100)}" /></div>
          </div>
          <div class="toggle-row" style="margin-top:14px">
            <div class="lbl">🎯 ช่วยร้องให้ตรงคีย์ <small>${melody ? "ดึงเสียงคุณเข้าหาโน้ตที่นักร้องต้นฉบับร้องอยู่ (ใช้หูฟังจะดีที่สุด)" : "กำลังวิเคราะห์ทำนองต้นฉบับ…"}</small></div>
            <button class="switch sm ${prefs.assist ? "on" : ""}" id="assistSwitch" ${melody ? "" : "disabled"} aria-label="เปิด/ปิดช่วยร้อง"></button>
          </div>
          <div class="ctl" ${prefs.assist ? "" : "hidden"} id="assistCtl"><div class="lbl"><span>ความแรงของการช่วย</span><span id="assistVal">${Math.round(prefs.assistStrength * 100)}%</span></div><input type="range" id="assistRange" min="20" max="100" step="10" value="${Math.round(prefs.assistStrength * 100)}" /></div>
          <div class="toggle-row" style="margin-top:12px">
            <div class="lbl">🎼 แถบโน้ต + คะแนน <small>โน้ตต้นฉบับ (ฟ้า) เทียบกับเสียงคุณ (เหลือง)</small></div>
            <button class="switch sm ${prefs.noteStrip ? "on" : ""}" id="stripSwitch" aria-label="เปิด/ปิดแถบโน้ต"></button>
          </div>
          <p class="hint tiny">💡 ถ้ามีเสียงหอน ให้ลดระดับไมค์ หรือหันไมค์ออกจากลำโพง — ใช้หูฟัง/ลำโพงแยกจะดีที่สุด · ไมค์ Bluetooth จะหน่วง 0.2–0.4 วิ แนะนำไมค์สาย/USB</p>
        </div>`;
      $("#micSwitch").onclick = async () => {
        if (mic.enabled) { mic.disable(); renderMicPanel(); return; }
        try {
          if (!engine.ctx) engine.ctx = new (window.AudioContext || window.webkitAudioContext)();
          if (engine.ctx.state === "suspended") await engine.ctx.resume();
          await mic.enable(engine.ctx); toast("🎙️ เปิดไมค์แล้ว ลองพูดดูสิ", "ok");
          score.hit = score.total = score.streak = score.best = 0; pitchTrail.length = 0;
        } catch (e) { toast(`เปิดไมค์ไม่ได้: ${esc(e.message)}<br><small>ตรวจสอบว่าอนุญาตให้ใช้ไมโครโฟนแล้ว</small>`, "err"); }
        renderMicPanel();
      };
      const mr = $("#micRange"); if (mr) mr.oninput = () => { mic.setVolume(mr.value / 100); $("#micVol").textContent = `${mr.value}%`; };
      const as = $("#assistSwitch");
      if (as) as.onclick = () => { prefs.assist = !prefs.assist; localStorage.setItem("kara.assist", prefs.assist ? "1" : "0"); mic.setAssist(prefs.assist); as.classList.toggle("on", prefs.assist); $("#assistCtl").hidden = !prefs.assist; toast(prefs.assist ? "🎯 เปิดช่วยร้องแล้ว — ร้องตามต้นฉบับได้เลย" : "ปิดช่วยร้อง"); };
      const ar = $("#assistRange");
      if (ar) ar.oninput = () => { prefs.assistStrength = ar.value / 100; localStorage.setItem("kara.assistStrength", prefs.assistStrength); mic.setStrength(prefs.assistStrength); $("#assistVal").textContent = `${ar.value}%`; };
      const ss = $("#stripSwitch");
      if (ss) ss.onclick = () => { prefs.noteStrip = !prefs.noteStrip; localStorage.setItem("kara.noteStrip", prefs.noteStrip ? "1" : "0"); ss.classList.toggle("on", prefs.noteStrip); updateStrip(); };
      mic.setAssist(prefs.assist); mic.setStrength(prefs.assistStrength);
      updateStrip();
      const er = $("#echoRange"); if (er) er.oninput = () => { mic.setEcho(er.value / 100); $("#echoVal").textContent = `${er.value}%`; };
    }

    async function prepare() {
      const btn = $("#prepBtn"); btn.disabled = true; btn.textContent = "กำลังส่งคำสั่ง…";
      try {
        const job = await jobs.prepare(card);
        brief = job; renderPanel();
        if (job.status === "done") onDone();
      } catch (e) { toast(`เริ่มไม่ได้: ${esc(e.message)}`, "err"); renderPanel(); }
    }

    async function onDone() {
      renderPanel();
      try {
        await engine.load(brief.vocals_url, brief.music_url);
        if (!alive()) { engine.destroy(); return; }
        drawKaraTag();
        if (audioOnly) { $("#transport").hidden = false; updateDur(); }
        renderPanel();
        if (!karaOn) { await setKara(true); toast("🎤 เปิดโหมดคาราโอเกะแล้ว ร้องได้เลย!", "ok"); }
        // Arrived here meaning to sing (queue click, "เริ่มร้องจากเพลงแรก", auto-advance):
        // start the stems as soon as they're loaded instead of waiting for the embed.
        // The engine used to only start once the video reported PLAYING, so an embed
        // that refused to start left the song silent -- nothing played at all. The
        // video catches up in onYTState when it does start; on an embed-blocked song
        // there is no video to wait for in the first place.
        if (pendingAutoplay) {
          try { engine.play(0); updatePP(); } catch (_) {}
          if (audioOnly) pendingAutoplay = false; // no embed will ever report PLAYING
        }
        if (mic.wasOn) { mic.wasOn = false; const s = $("#micSwitch"); if (s) s.click(); }
      } catch (e) { toast(`โหลดเสียงไม่ได้: ${esc(e.message)}`, "err"); }
    }

    offJobs = jobs.on((b) => {
      if (b.video_id !== vid) return;
      const wasDone = brief && brief.status === "done";
      brief = b;
      if (b.title) { $("#wTitle").textContent = b.title; card.title = b.title; }
      if (b.status === "done" && !wasDone) onDone(); else renderPanel();
    });

    onKey = (e) => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
      if (e.code === "Space") { e.preventDefault(); togglePlay(); }
      else if (e.key === "k" || e.key === "K") { if (engine.buffers) setKara(!karaOn); }
      else if (e.key === "n" || e.key === "N") playNext(false);
      else if (e.key === "v" || e.key === "V") toggleVocal();
      else if (e.key === "m" || e.key === "M") { const s = $("#micSwitch"); if (s) s.click(); }
      else if (e.key === "[" || e.key === "]") { const b = $(e.key === "[" ? "#pitchDown" : "#pitchUp"); if (b) b.click(); }
      else if (e.key === "-" || e.key === "=" || e.key === "+") { const b = $(e.key === "-" ? "#tempoDown" : "#tempoUp"); if (b) b.click(); }
      else if (e.key === "ArrowLeft" || e.key === "ArrowRight") seekTo(curTime() + (e.key === "ArrowLeft" ? -5 : 5));
    };
    document.addEventListener("keydown", onKey);

    if (!brief) { try { brief = (await api.get(`/api/kara/lookup/${vid}`)).job; if (brief) jobs.set(brief); } catch (_) {} }
    if (!alive()) return;
    party.now(vid, $("#wTitle").textContent || title0);
    renderPanel();
    if (brief && brief.status === "done") onDone();

    const side = $("#sideList");
    function fillSide(list, title) {
      $("#sideTitle").textContent = title;
      side.innerHTML = "";
      if (!list.length) { side.innerHTML = `<p class="hint muted">ไม่พบเพลง ลองคำค้นอื่นดูนะ</p>`; return; }
      list.slice(0, 20).forEach((c) => side.appendChild(makeCard(c, true)));
    }
    $("#sideSearch").onsubmit = async (e) => {
      e.preventDefault();
      const q = $("#sideQ").value.trim(); if (!q) return;
      side.innerHTML = '<div class="spinner"></div>';
      try {
        const data = await api.get(`/api/kara/search?q=${encodeURIComponent(q)}`);
        if (!alive()) return;
        maxDuration = data.max_duration_sec || maxDuration;
        fillSide(data.results.filter((c) => c.video_id !== vid), `ผลค้นหา “${q}”`);
      } catch (err) { side.innerHTML = `<p class="hint muted">${esc(err.message)}</p>`; }
    };
    let rel = lastResults.filter((c) => c.video_id !== vid);
    if (!rel.length && title0) {
      try { rel = (await api.get(`/api/kara/search?q=${encodeURIComponent(title0.replace(/[\[\(].*?[\]\)]/g, "").slice(0, 60))}`)).results.filter((c) => c.video_id !== vid); } catch (_) {}
    }
    if (!alive()) return;
    fillSide(rel, "เพลงที่เกี่ยวข้อง");
  }

  /* ------------------------------------------------------------ license */
  let licenseState = null;
  async function refreshLicense(force = false) {
    try { licenseState = await (force ? api.post("/api/kara/license/refresh", {}) : api.get("/api/kara/license")); } catch (_) { licenseState = null; }
    drawLicNav();
    return licenseState;
  }
  function drawLicNav() {
    const t = $("#licNavText"); if (!t) return;
    const s = licenseState;
    if (!s) { t.textContent = "ไลเซนส์"; return; }
    if (s.licensed) t.textContent = s.plan === "life" ? "Lifetime" : `ถึง ${(s.expires_at || "").slice(0, 10)}`;
    else if (s.key) t.textContent = "ไลเซนส์มีปัญหา";
    else t.textContent = `ทดลองใช้ เหลือ ${s.trial.left}/${s.trial.limit} เพลง`;
    $("#licNav").classList.toggle("warn", !s.licensed);
  }
  function licenseProblemToast(detail) {
    const msg = (detail && detail.message) || "ต้องมีไลเซนส์เพื่อทำคาราโอเกะ";
    toast(`🔑 ${esc(msg)}<br><small>กดเพื่อไปหน้าไลเซนส์</small>`, "err", () => (location.hash = "#/license"));
  }
  async function loadMaintenance() {
    const meta = $("#maintMeta"); if (!meta) return;
    const draw = (m) => {
      meta.innerHTML = `<div><span>เวอร์ชันที่ใช้อยู่</span><b>${esc(m.ytdlp_current)}</b></div>
        <div><span>เวอร์ชันล่าสุด</span><b>${esc(m.ytdlp_latest || "—")}</b></div>
        <div><span>ตรวจล่าสุด</span><b>${m.last_check ? new Date(m.last_check * 1000).toLocaleString("th-TH") : "ยังไม่เคย"}</b></div>`;
      $("#maintMsg").innerHTML = m.restart_required ? `✅ ติดตั้ง ${esc(m.ytdlp_installed)} แล้ว — <b>ปิดแล้วเปิดแอปใหม่</b>เพื่อใช้งาน` : esc(m.message || m.last_result || "");
      const b = $("#maintUpdate"); b.disabled = !!m.busy; b.textContent = m.busy ? "กำลังอัปเดต…" : "⬆️ อัปเดตตัวโหลด YouTube เดี๋ยวนี้";
    };
    try { draw(await api.get("/api/kara/license/maintenance")); } catch (e) { meta.innerHTML = `<div><span>${esc(e.message)}</span></div>`; }
    $("#maintUpdate").onclick = async () => {
      $("#maintUpdate").disabled = true; $("#maintUpdate").textContent = "กำลังตรวจสอบ/ติดตั้ง… (อาจใช้เวลาสักครู่)";
      try { draw(await api.post("/api/kara/license/maintenance/update", {})); } catch (e) { $("#maintMsg").textContent = e.message; $("#maintUpdate").disabled = false; }
    };
  }
  async function renderLicensePage() {
    setNav("license"); spinner();
    const s = await refreshLicense(true);
    const draw = (st, busy = "") => {
      const lic = st || {};
      const statusLine = !st ? "ติดต่อ backend ไม่ได้"
        : lic.licensed ? `✅ ใช้งานได้ — แพลน <b>${esc(lic.plan_label)}</b>${lic.expires_at ? ` · หมดอายุ ${esc(lic.expires_at.slice(0, 10))}` : " · ไม่มีวันหมดอายุ"}${lic.reason === "grace" ? " · <span class='warn'>ออฟไลน์อยู่ จะตรวจสอบอีกครั้งเมื่อต่อเน็ต</span>" : ""}`
        : lic.key ? `⚠️ คีย์ <b>${esc(lic.key_masked)}</b> ใช้งานไม่ได้: ${esc(lic.message || lic.reason || "")}`
        : `🎁 โหมดทดลองใช้ — ทำคาราโอเกะได้อีก <b>${lic.trial ? lic.trial.left : 0}</b> จาก ${lic.trial ? lic.trial.limit : 0} เพลง`;
      view.innerHTML = `
        <div class="lic">
          <div class="card-lic">
            <h2>🔑 ไลเซนส์</h2>
            <p class="status">${statusLine}</p>
            ${lic.licensed || (lic.key && lic.reason !== "moved") ? "" : ""}
            <div class="lic-form">
              <label>ไลเซนส์คีย์ (ได้รับทางอีเมลหลังชำระเงิน)</label>
              <div class="row"><input id="licKey" placeholder="KARA-XXXX-XXXX-XXXX-XXXX" value="${esc(lic.key || "")}" autocomplete="off" spellcheck="false" /><button class="bigbtn slim" id="licActivate">${lic.key ? (lic.reason === "moved" ? "ย้ายกลับมาเครื่องนี้" : "ยืนยันคีย์อีกครั้ง") : "เปิดใช้งาน"}</button></div>
              <p class="hint tiny" id="licMsg">${esc(busy)}</p>
            </div>
            <div class="lic-meta">
              <div><span>เครื่องนี้</span><b>${esc(lic.machine_name || "")}</b></div>
              ${lic.transfers_left != null ? `<div><span>ย้ายเครื่องได้อีก</span><b>${lic.transfers_left} ครั้ง / 30 วัน</b></div>` : ""}
              <div><span>เซิร์ฟเวอร์</span><b>${esc((lic.server || "").replace(/^https?:\/\//, ""))}</b></div>
            </div>
            <p class="hint">1 คีย์ใช้ได้ 1 เครื่องในเวลาเดียวกัน — ใส่คีย์ที่เครื่องใหม่ได้เลย เครื่องเก่าจะหยุดใช้งานเอง (กลับมาใช้เครื่องเก่าก็กด "ย้ายกลับมาเครื่องนี้")</p>
            <div class="lic-actions">
              <button class="act" id="licRefresh">🔄 ตรวจสอบสถานะ</button>
              ${lic.key ? `<button class="act danger" id="licRelease">ปลดคีย์ออกจากเครื่องนี้</button>` : ""}
            </div>
          </div>
          <div class="card-lic" id="maintBox" style="margin-top:18px">
            <h2>🛠 ตัวโหลด YouTube (yt-dlp)</h2>
            <p class="hint">YouTube เปลี่ยนระบบเป็นระยะ แอปจะเช็คเวอร์ชันใหม่ให้ทุกสัปดาห์อัตโนมัติ ถ้าเตรียมเพลงใหม่ไม่ได้ ให้กดอัปเดตตรงนี้แล้วเปิดแอปใหม่</p>
            <div class="lic-meta" id="maintMeta"><div><span>กำลังตรวจสอบ…</span></div></div>
            <div class="lic-actions"><button class="act" id="maintUpdate">⬆️ อัปเดตตัวโหลด YouTube เดี๋ยวนี้</button></div>
            <p class="hint tiny" id="maintMsg"></p>
          </div>
        </div>`;
      loadMaintenance();
      $("#licActivate").onclick = async () => {
        const key = $("#licKey").value.trim(); if (!key) return;
        $("#licMsg").textContent = "กำลังตรวจสอบ…"; $("#licActivate").disabled = true;
        try {
          const r = await api.post("/api/kara/license/activate", { key });
          licenseState = r; drawLicNav();
          if (r.licensed) { toast("✅ เปิดใช้งานไลเซนส์แล้ว", "ok"); draw(r); }
          else draw(r, r.error || "");
        } catch (e) { draw(licenseState, e.message); }
      };
      $("#licRefresh").onclick = async () => { draw(await refreshLicense(true), "ตรวจสอบแล้ว"); };
      const rel = $("#licRelease");
      if (rel) rel.onclick = async () => { if (!confirm("ปลดคีย์ออกจากเครื่องนี้? (ใส่ใหม่ได้ทุกเมื่อ)")) return; try { licenseState = await api.post("/api/kara/license/release", {}); } catch (_) {} drawLicNav(); draw(licenseState); };
    };
    draw(s);
  }

  /* ------------------------------------------------------------ devices */
  async function renderDevicesPage() {
    setNav("devices"); spinner();
    let timer = null;
    const draw = (d, note = "") => {
      if (!location.hash.startsWith("#/devices")) return;
      const devList = (list, kind, icon) => list.length ? list.map((x) => `<button class="devrow ${x.current ? "current" : ""}" data-kind="${kind}" data-uid="${esc(x.uid)}">${icon} ${esc(x.name)} ${x.current ? "<span class='now'>กำลังใช้</span>" : ""}</button>`).join("") : `<p class="hint muted">ไม่พบอุปกรณ์</p>`;
      const bt = d.bluetooth || {};
      view.innerHTML = `
        <div class="lic">
          <div class="card-lic">
            <h2>🔊 ลำโพง / เสียงออก</h2>
            <p class="hint">เลือกอุปกรณ์ที่จะให้เสียงเพลงและไมค์ออก (รวมลำโพง Bluetooth ที่เชื่อมต่อแล้ว) — มีผลทั้งแอปและระบบ</p>
            <div class="devlist">${devList(d.outputs || [], "output", "🔈")}</div>
          </div>
          <div class="card-lic" style="margin-top:18px">
            <h2>🎙️ ไมโครโฟน / เสียงเข้า</h2>
            <p class="hint">ไมค์ที่เลือกตรงนี้คือไมค์ที่แอปจะใช้ตอนเปิดสวิตช์ไมโครโฟน (ถ้าเปิดไมค์ค้างอยู่ ให้ปิดแล้วเปิดใหม่)</p>
            <div class="devlist">${devList(d.inputs || [], "input", "🎤")}</div>
          </div>
          <div class="card-lic" style="margin-top:18px">
            <h2>📶 Bluetooth</h2>
            ${bt.available ? `
              <p class="hint">อุปกรณ์ที่เคยจับคู่ไว้ — กดเพื่อเชื่อมต่อ/ตัดการเชื่อมต่อ เมื่อเชื่อมต่อแล้วจะโผล่ในรายการลำโพง/ไมค์ด้านบน</p>
              <div class="devlist">${(bt.devices || []).length ? bt.devices.map((x) => `<button class="devrow ${x.connected ? "current" : ""}" data-bt="${esc(x.address)}" data-connected="${x.connected ? 1 : 0}">${x.connected ? "🟢" : "⚪️"} ${esc(x.name)} <span class="now">${x.connected ? "เชื่อมต่อแล้ว · กดเพื่อตัด" : "กดเพื่อเชื่อมต่อ"}</span></button>`).join("") : `<p class="hint muted">ยังไม่มีอุปกรณ์ที่จับคู่ไว้</p>`}</div>
              <p class="hint tiny">Bluetooth ${bt.power ? "เปิดอยู่" : "ปิดอยู่"} · <button class="linkbtn" id="btPower">${bt.power ? "ปิด Bluetooth" : "เปิด Bluetooth"}</button></p>`
              : `<div class="error-box">${esc(bt.reason || "ใช้ Bluetooth ไม่ได้")}</div>`}
            <div class="lic-actions"><button class="act" id="btPair">➕ จับคู่อุปกรณ์ใหม่ (เปิดการตั้งค่า macOS)</button><button class="act" id="sndSettings">⚙️ การตั้งค่าเสียงของ macOS</button><button class="act" id="devRefresh">🔄 รีเฟรช</button></div>
            <p class="hint tiny" id="devMsg">${esc(note)}</p>
          </div>
        </div>`;
      const post = async (path, body, busyLabel) => {
        $("#devMsg").textContent = busyLabel || "กำลังทำงาน…";
        try { draw(await api.post(path, body), "เรียบร้อย"); } catch (e) { $("#devMsg").textContent = e.message; }
      };
      view.querySelectorAll(".devrow[data-uid]").forEach((b) => b.onclick = () => post(`/api/kara/devices/${b.dataset.kind}`, { uid: b.dataset.uid }, "กำลังเปลี่ยนอุปกรณ์…"));
      view.querySelectorAll(".devrow[data-bt]").forEach((b) => b.onclick = () => post(`/api/kara/devices/bluetooth/${b.dataset.connected === "1" ? "disconnect" : "connect"}`, { address: b.dataset.bt }, b.dataset.connected === "1" ? "กำลังตัดการเชื่อมต่อ…" : "กำลังเชื่อมต่อ… (เปิดอุปกรณ์ไว้ด้วย)"));
      const bp = $("#btPower"); if (bp) bp.onclick = () => post("/api/kara/devices/bluetooth/power", { on: !bt.power });
      $("#btPair").onclick = () => api.post("/api/kara/devices/open-settings", {});
      $("#sndSettings").onclick = () => api.post("/api/kara/devices/open-sound-settings", {});
      $("#devRefresh").onclick = () => load("รีเฟรชแล้ว");
    };
    const load = async (note) => { try { draw(await api.get("/api/kara/devices"), note); } catch (e) { view.innerHTML = `<div class="empty">${esc(e.message)}</div>`; } };
    await load();
    timer = setInterval(() => { if (location.hash.startsWith("#/devices")) load(); else clearInterval(timer); }, 6000);
    pageCleanup = () => clearInterval(timer);
  }

  /* --------------------------------------------------------- party page */
  async function renderPartyPage() {
    setNav("party"); spinner();
    await party.refresh();
    let pageUrl = null;
    const draw = async () => {
      if (!location.hash.startsWith("#/party")) return;
      const s = party.state || {};
      const urls = s.lan_urls || [];
      // pageUrl sticks once the host picks another network, so a redraw (queue
      // change, guest joining) doesn't snap the QR back to the top-ranked one.
      const url = pageUrl || s.lan_url || (urls[0] && urls[0].url) || null;
      view.innerHTML = `
        <div class="lic">
          <div class="card-lic">
            <div class="toggle-row">
              <div class="lbl" style="font-size:20px">🎉 โหมดปาร์ตี้ <small>${s.on ? "เปิดอยู่ — เพื่อนสแกน QR แล้วต่อคิวจากมือถือได้เลย" : "ให้เพื่อน ๆ ในวง Wi-Fi เดียวกันค้นหาและต่อคิวเพลงจากมือถือ"}</small></div>
              <button class="switch ${s.on ? "on" : ""}" id="partySwitch" aria-label="เปิด/ปิดปาร์ตี้"></button>
            </div>
            <div class="lic-form" style="margin-top:14px"><label>ชื่อเจ้าบ้าน (แสดงข้างเพลงที่คุณต่อคิวเอง)</label><div class="row"><input id="hostName" value="${esc(s.host_name || "")}" style="text-transform:none;font-family:inherit;letter-spacing:0" /><button class="act" id="hostSave">บันทึก</button></div></div>
            ${s.on ? `
            <div class="party-qr">
              ${url ? `<img src="/api/qr?url=${encodeURIComponent(url)}" alt="QR" /><div><div class="hint">เพื่อนเปิดกล้องมือถือสแกน หรือพิมพ์ที่อยู่นี้ในเบราว์เซอร์ (ต้องอยู่ Wi-Fi เดียวกัน)</div><div class="url">${esc(url)}</div><p class="hint tiny">ไม่ต้องติดตั้งแอป · เพื่อนตั้งชื่อตัวเอง → หาเพลง → ต่อคิว เพลงจะถูกเตรียมล่วงหน้าให้ทันที · ลบได้เฉพาะเพลงของตัวเอง</p></div>` : `<div class="error-box">หา IP ในวง Wi-Fi ไม่เจอ — ตรวจว่าเครื่องต่อ Wi-Fi อยู่</div>`}
            </div>
            ${urls.length > 1 ? `<div class="net-pick">
              <div class="hint">เครื่องนี้ต่ออยู่หลายเครือข่าย — ถ้ามือถือสแกนแล้วเข้าไม่ได้ ให้เลือกวงที่มือถืออยู่:</div>
              ${urls.map((u) => `<button class="netbtn ${u.url === url ? "on" : ""}" data-url="${esc(u.url)}">${esc(u.ip)}<small>${u.wifi ? "Wi-Fi" : u.primary ? "เน็ตหลัก" : esc(u.iface || "อื่น ๆ")}</small></button>`).join("")}
            </div>` : ""}
            <div class="lic-meta"><div><span>เพลงในคิว</span><b>${(s.queue || []).length}</b></div><div><span>คนที่ต่อคิวแล้ว</span><b>${(s.guests || []).join(", ") || "—"}</b></div><div><span>กำลังร้อง</span><b>${s.now ? esc(s.now.title) : "—"}</b></div></div>
            <div class="qwrap" style="margin-top:14px">${queueListHTML(null)}</div>` : ""}
          </div>
        </div>`;
      $("#partySwitch").onclick = async () => { try { await party.setOn(!party.on, $("#hostName").value.trim()); toast(party.on ? "🎉 เปิดปาร์ตี้แล้ว — ให้เพื่อนสแกน QR ได้เลย" : "ปิดปาร์ตี้แล้ว"); } catch (e) { toast(e.message, "err"); } draw(); };
      $("#hostSave").onclick = async () => { try { await party.setOn(party.on, $("#hostName").value.trim()); toast("บันทึกชื่อแล้ว"); } catch (e) { toast(e.message, "err"); } };
      view.querySelectorAll(".netbtn").forEach((b) => b.onclick = () => { pageUrl = b.dataset.url; draw(); });
      bindQueueList(view);
    };
    await draw();
    const onEvt = () => draw();
    document.addEventListener("kara:party", onEvt); document.addEventListener("kara:queue", onEvt);
    pageCleanup = () => { document.removeEventListener("kara:party", onEvt); document.removeEventListener("kara:queue", onEvt); };
  }

  /* ------------------------------------------------------------- router */
  function route() {
    const h = location.hash || "#/";
    navToken++;
    view.classList.remove("watch-page");
    if (!h.startsWith("#/watch/")) autoplayNext = false;
    if (pageCleanup) { pageCleanup(); pageCleanup = null; }
    let m;
    if ((m = /^#\/watch\/([A-Za-z0-9_-]{11})/.exec(h))) return renderWatch(m[1]);
    if ((m = /^#\/search\?q=(.*)$/.exec(h))) return renderSearch(decodeURIComponent(m[1]));
    if (h.startsWith("#/library")) return renderLibrary();
    if (h.startsWith("#/queue")) return renderQueuePage();
    if (h.startsWith("#/license")) return renderLicensePage();
    if (h.startsWith("#/devices")) return renderDevicesPage();
    if (h.startsWith("#/party")) return renderPartyPage();
    $("#searchInput").value = "";
    return renderHome();
  }
  window.addEventListener("hashchange", route);
  document.querySelector('.navbtn[data-nav="library"]').addEventListener("click", (e) => {
    if (location.hash.startsWith("#/watch/") && window.__kara && window.__kara.toggleLib) { e.preventDefault(); window.__kara.toggleLib(); }
  });
  // Same deal for the party button: leaving the watch page tears down the player and the audio
  // engine, so while a song is playing show the party controls in the sidebar instead of routing.
  document.querySelector('.navbtn[data-nav="party"]').addEventListener("click", (e) => {
    if (location.hash.startsWith("#/watch/") && window.__kara && window.__kara.toggleParty) { e.preventDefault(); window.__kara.toggleParty(); }
  });
  $("#searchForm").onsubmit = (e) => {
    e.preventDefault();
    const q = $("#searchInput").value.trim();
    if (q) location.hash = `#/search?q=${encodeURIComponent(q)}`;
  };

  queue.load(); playlists.load(); updateQueueBadge(); refreshLicense();
  party.refresh().then(() => party.startPolling());
  jobs.loadLibrary().catch(() => {}).finally(() => {
    route();
    // Songs waiting in the queue must end up ready: re-submit any whose job is missing or failed.
    queue.items.forEach((c) => {
      const b = jobs.get(c.video_id);
      if (!b || b.status === "error") jobs.prepare(c).catch(() => {});
    });
  });
})();
