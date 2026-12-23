/* Scheduler UI: FullCalendar front end over the Python Google Calendar bridge. */
const GOOGLE_COLORS = {
  1: "#7986cb", 2: "#33b679", 3: "#8e24aa", 4: "#e67c73", 5: "#f6bf26", 6: "#f4511e",
  7: "#039be5", 8: "#7c8191", 9: "#3f51b5", 10: "#0b8043", 11: "#d50000",
};
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Seoul";

function isoLocal(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${ymd(d)}T${hm(d)}:00${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
function store(key, value) {
  try {
    if (value === undefined) return JSON.parse(localStorage.getItem("scheduler." + key));
    localStorage.setItem("scheduler." + key, JSON.stringify(value));
  } catch { return null; }
}

/* ---------- backend bridge ---------- */
let api = null;
let demo = false;
function waitForApi() {
  return new Promise((resolve) => {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.status) return resolve(window.pywebview.api);
    window.addEventListener("pywebviewready", () => resolve(window.pywebview.api), { once: true });
    setTimeout(() => resolve(null), 2500);
  });
}
// loading bar: anything the user waits on shows a thin bar + label once it takes longer than 0.3s
// (quiet background work — autosave, change polling — never shows it)
const BUSY_QUIET = new Set(["local_save", "local_stamps", "list_changes", "status", "data_folder"]);
const BUSY_TEXT = { create_event: "저장 중…", update_event: "저장 중…", delete_event: "삭제 중…", list_events: "불러오는 중…", list_calendars: "캘린더 불러오는 중…",
  local_load: "데이터 불러오는 중…", login: "로그인 기다리는 중…", logout: "로그아웃 중…", choose_data_folder: "폴더 옮기는 중…" };
const busyJobs = new Map();
let busySeq = 0, busyT = null, busySlowT = null;
function busyShow() {
  const el = $("busyBar");
  if (!el) return;
  const last = [...busyJobs.values()].pop();
  if (!last) { clearTimeout(busyT); busyT = null; clearTimeout(busySlowT); busySlowT = null; el.classList.remove("on", "slow"); return; }
  el.querySelector(".busy-text").textContent = last;
  if (!el.classList.contains("on") && !busyT) busyT = setTimeout(() => { busyT = null; if (busyJobs.size) el.classList.add("on"); }, 300);
  if (!busySlowT) busySlowT = setTimeout(() => { if (busyJobs.size) el.classList.add("slow"); }, 10000); // still waiting after 10 s
}
function busy(text) {
  const id = ++busySeq;
  busyJobs.set(id, text || "처리 중…");
  busyShow();
  return () => { busyJobs.delete(id); busyShow(); };
}
async function call(name, ...args) {
  const done = BUSY_QUIET.has(name) ? null : busy(BUSY_TEXT[name]);
  let res;
  try { res = await api[name](...args); } finally { if (done) done(); }
  if (!res || !res.ok) throw new Error(res && res.error ? res.error : "알 수 없는 오류가 났어요.");
  return res.data;
}

/* ---------- ui helpers ---------- */
let toastTimer;
// action: { label, fn } adds a button to the toast (e.g. 되돌리기), and the toast stays a little longer
function toast(msg, isErr = false, action) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.toggle("err", isErr);
  t.classList.toggle("has-act", !!action);
  if (action) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "toast-act"; b.textContent = action.label;
    b.onclick = () => { clearTimeout(toastTimer); t.classList.add("hidden"); action.fn(); };
    t.appendChild(b);
  }
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), isErr || action ? 5000 : 2200);
}
let lastSync = null;
function setSync(state, text) {
  $("syncDot").className = "sync-dot " + state;
  if (text) $("syncText").textContent = text;
  else if (state === "ok") {
    lastSync = new Date();
    $("syncText").textContent = `동기화됨 · ${hm(lastSync)}`;
  }
  $("refreshBtn").classList.toggle("spin", state === "busy");
}

/* ---------- state ---------- */
let calendars = [];
let hidden = new Set();
let calendar = null;
let miniMonth = startOfDay(new Date()); miniMonth.setDate(1);

const calById = (id) => calendars.find((c) => c.id === id);
const visibleIds = () => calendars.filter((c) => !hidden.has(c.id)).map((c) => c.id);
const colorOf = (e) => (e.colorId && GOOGLE_COLORS[e.colorId]) || (calById(e.calendarId) || {}).color || "#4f8cff";

/* ---------- projects (stored on each event as a private extended property) ---------- */
const projects = new Set(store("projects") || []);
function rememberProjects(names) {
  let changed = false;
  names.forEach((n) => { n = (n || "").trim(); if (n && !projects.has(n)) { projects.add(n); changed = true; } });
  if (!changed) return;
  store("projects", [...projects]);
  renderProjectList();
}
function renderProjectList() {
  const dl = $("projectList");
  dl.innerHTML = "";
  const names = new Set([...projects, ...(window.Workspace ? Workspace.projectNames() : [])]);
  [...names].sort((a, b) => a.localeCompare(b, "ko")).forEach((p) => {
    const o = document.createElement("option"); o.value = p; dl.appendChild(o);
  });
}

/* ---------- themed pick lists in the editor (instead of the browser's own select / datalist popups) ---------- */
let pickMenu = null;
function closePick() {
  if (!pickMenu) return;
  pickMenu.remove(); pickMenu = null;
  document.removeEventListener("mousedown", pickOutside, true);
}
function pickOutside(e) { if (pickMenu && !pickMenu.contains(e.target) && !pickMenu._a.contains(e.target)) closePick(); }
window.addEventListener("resize", closePick);
document.addEventListener("scroll", (e) => { if (pickMenu && !pickMenu.contains(e.target)) closePick(); }, true);
// items: [{ label, value, color, sel }]
function openPick(anchor, items, onPick) {
  closePick();
  if (!items.length) return;
  const m = document.createElement("div");
  m.className = "dd-menu pick-menu"; m._a = anchor;
  items.forEach((o) => {
    const it = document.createElement("button");
    it.type = "button"; it.tabIndex = -1;
    it.className = "dd-item" + (o.sel ? " sel" : "");
    it.innerHTML = `${o.color ? '<span class="dd-dot"></span>' : ""}<span class="dd-text"></span><span class="dd-check">${o.sel ? "✓" : ""}</span>`;
    if (o.color) it.querySelector(".dd-dot").style.setProperty("--c", o.color);
    it.querySelector(".dd-text").textContent = o.label;
    it.onmousedown = (e) => e.preventDefault(); // the box keeps the cursor
    it.onclick = () => { closePick(); onPick(o); };
    m.appendChild(it);
  });
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect();
  m.style.width = r.width + "px";
  m.style.left = Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + "px";
  const below = innerHeight - r.bottom - 14, above = r.top - 14;
  if (below < Math.min(m.offsetHeight, 180) && above > below) { m.style.maxHeight = Math.min(320, above) + "px"; m.style.top = r.top - m.offsetHeight - 6 + "px"; m.classList.add("up"); }
  else { m.style.maxHeight = Math.min(320, below) + "px"; m.style.top = r.bottom + 6 + "px"; }
  pickMenu = m;
  document.addEventListener("mousedown", pickOutside, true);
  const cur = m.querySelector(".sel");
  if (cur) cur.scrollIntoView({ block: "nearest" });
}
// ↑ ↓ move through the open list; returns the highlighted row
function pickMove(step) {
  const rows = [...pickMenu.querySelectorAll(".dd-item")];
  let i = rows.findIndex((x) => x.classList.contains("kb"));
  if (i < 0) i = step > 0 ? -1 : rows.length;
  rows.forEach((x) => x.classList.remove("kb"));
  const row = rows[(i + step + rows.length) % rows.length];
  row.classList.add("kb"); row.scrollIntoView({ block: "nearest" });
}
// 프로젝트 칸: type to filter, or pick from the list
function projPick() {
  const inp = $("fProject");
  if (inp.disabled) return;
  const q = inp.value.trim().toLowerCase();
  const cols = window.Workspace && Workspace.projectColors ? Workspace.projectColors() : {};
  const names = [...new Set([...projects, ...(window.Workspace ? Workspace.projectNames() : [])])].sort((a, b) => a.localeCompare(b, "ko"));
  const exact = names.some((n) => n.toLowerCase() === q);
  const list = names.filter((n) => !q || exact || n.toLowerCase().includes(q));
  openPick(inp, list.map((n) => ({ label: n, value: n, color: cols[n], sel: n.toLowerCase() === q })), (o) => { inp.value = o.value; inp.focus(); });
}
// 캘린더 칸: the real <select> stays (hidden) as the value holder; a themed button stands in for it
function paintCalPick() {
  const sel = $("fCalendar");
  let b = $("fCalendarBtn");
  if (!b) {
    b = document.createElement("button");
    b.type = "button"; b.id = "fCalendarBtn"; b.className = "input pick-btn";
    sel.after(b); sel.classList.add("hidden");
    b.onclick = () => {
      if (pickMenu && pickMenu._a === b) return closePick();
      openPick(b, [...sel.options].map((o) => ({ label: o.textContent, value: o.value, color: (calById(o.value) || {}).color, sel: o.value === sel.value })),
        (o) => { if (o.value !== sel.value) { sel.value = o.value; sel.dispatchEvent(new Event("change")); } paintCalPick(); b.focus(); });
    };
    b.onkeydown = (e) => {
      if (!pickMenu || pickMenu._a !== b) { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); b.click(); } return; }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); pickMove(e.key === "ArrowDown" ? 1 : -1); }
      else if (e.key === "Enter" || e.key === " ") { const row = pickMenu.querySelector(".kb"); if (row) { e.preventDefault(); e.stopPropagation(); row.click(); } }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closePick(); }
      else if (e.key === "Tab") closePick();
    };
  }
  const o = sel.options[sel.selectedIndex];
  b.innerHTML = '<span class="dd-dot"></span><span class="dd-label"></span><span class="dd-caret">⌄</span>';
  b.querySelector(".dd-dot").style.setProperty("--c", (calById(sel.value) || {}).color || "transparent");
  b.querySelector(".dd-label").textContent = o ? o.textContent : "";
  b.disabled = sel.disabled;
}
addEventListener("DOMContentLoaded", () => {
  const inp = $("fProject");
  if (!inp) return;
  inp.removeAttribute("list"); inp.autocomplete = "off";
  inp.addEventListener("input", projPick);
  inp.addEventListener("click", () => (pickMenu && pickMenu._a === inp ? closePick() : projPick()));
  inp.addEventListener("blur", () => { if (pickMenu && pickMenu._a === inp) closePick(); });
  inp.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const open = pickMenu && pickMenu._a === inp;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (!open) projPick(); if (pickMenu) pickMove(e.key === "ArrowDown" ? 1 : -1); }
    else if (e.key === "Enter" && open) { const row = pickMenu.querySelector(".kb"); if (row) { e.preventDefault(); e.stopPropagation(); row.click(); } else closePick(); }
    else if (e.key === "Escape" && open) { e.preventDefault(); e.stopPropagation(); closePick(); }
  });
});

/* ---------- theme ---------- */
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  // half-light / half-dark circle; the lit half flips with the theme
  $("themeBtn").innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" class="theme-ico ${t}" aria-hidden="true">` +
    '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2"/>' +
    '<path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor"/></svg>';
  $("themeBtn").title = t === "light" ? "다크 모드로" : "라이트 모드로";
  store("theme", t);
}

/* ---------- setup / login ---------- */
function showSetup(kind, status) {
  const box = $("setup"), actions = $("setupActions");
  actions.innerHTML = "";
  const btn = (label, cls, fn) => {
    const b = document.createElement("button");
    b.className = cls; b.textContent = label; b.onclick = fn; actions.appendChild(b);
  };
  if (kind === "noSecret") {
    $("setupTitle").textContent = "구글 캘린더 연결 준비";
    $("setupText").innerHTML =
      "구글에서 받은 <code>credentials.json</code> 파일을 아래 설정 폴더에 넣어 주세요.\n" +
      `<code>${status.dataDir}</code>\n파일을 넣은 뒤 ‘다시 확인’을 누르면 돼요.`;
    btn("설정 폴더 열기", "btn-ghost", () => call("open_data_folder"));
    btn("다시 확인", "btn-primary", boot);
  } else if (window.WebApi && api === window.WebApi && WebApi.cloud()) {
    // phone / web: 1) Microsoft (the OneDrive data folder) 2) Google Calendar
    const step = (status && status.webStep) || "ms";
    $("setupTitle").textContent = step === "ms" ? "1단계 · OneDrive 연결" : "2단계 · 구글 캘린더 연결";
    $("setupText").textContent = step === "ms"
      ? "PC 앱과 같은 데이터(할 일 · 기록 · 메모 · 일기 · 지출)를 쓰려면 OneDrive에 로그인해 주세요.\nPC 앱이 쓰는 Scheduler 폴더를 찾아서 연결해요."
      : "이제 구글 계정으로 로그인하면 캘린더 일정을 불러와요.\n팝업 창이 뜨면 로그인하고 캘린더 접근을 허용해 주세요.";
    if (status && status.loginError) $("setupErr").textContent = "로그인하지 못했어요: " + status.loginError;
    const label = step === "ms" ? "Microsoft 계정으로 로그인" : "구글 계정으로 로그인";
    btn(label, "btn-primary login-btn", async (ev) => {
      const b = ev.currentTarget, err = $("setupErr");
      b.disabled = true; b.textContent = "로그인 중…"; err.textContent = "";
      try { await call("login"); await boot(); }
      catch (e) { err.textContent = `로그인하지 못했어요: ${e.message}\n다시 시도해 주세요.`; b.disabled = false; b.textContent = label; }
    });
  } else {
    $("setupTitle").textContent = "Scheduler에 로그인";
    $("setupText").textContent =
      "구글 계정으로 로그인하면 캘린더 일정을 불러와요.\n버튼을 누르면 브라우저가 열리고, 로그인 후 캘린더 접근을 허용하면 바로 연결돼요.";
    btn("구글 계정으로 로그인", "btn-primary login-btn", async (ev) => {
      const b = ev.currentTarget, err = $("setupErr");
      b.disabled = true; b.textContent = "브라우저에서 로그인 중…"; err.textContent = "";
      try { await call("login"); box.classList.add("hidden"); box.classList.remove("full"); await start(); }
      catch (e) { err.textContent = `로그인하지 못했어요: ${e.message}\n다시 시도해 주세요.`; b.disabled = false; b.textContent = "구글 계정으로 로그인"; }
    });
  }
  box.classList.toggle("full", kind !== "noSecret");
  box.classList.remove("hidden");
}

async function boot() {
  const found = await waitForApi();
  if (found) api = found;
  else if (window.WebApi && WebApi.active()) api = window.WebApi; // mobile / web version
  else { api = window.MockApi; demo = true; }
  try {
    const st = await call("status");
    if (!st.hasClientSecret) return showSetup("noSecret", st);
    if (!st.loggedIn) return showSetup("login", st);
    $("setup").classList.add("hidden");
    await start(st);
  } catch (e) { toast(e.message, true); }
}

/* ---------- calendars sidebar ---------- */
async function loadCalendars() {
  calendars = await call("list_calendars");
  const saved = store("hidden");
  hidden = new Set(Array.isArray(saved) ? saved : calendars.filter((c) => c.selected === false).map((c) => c.id));
  renderCalendarList();
}
// the calendar list lives in 설정 › 캘린더 (moved there when settings open), so keep a handle that works while it is detached
let calListEl = null;
window.calListEl = () => calListEl || (calListEl = $("calList"));
function renderCalendarList() {
  const ul = window.calListEl();
  ul.innerHTML = "";
  $("calCount").textContent = `${calendars.length - hidden.size}/${calendars.length}`;
  calendars.forEach((c) => {
    const li = document.createElement("li");
    li.className = hidden.has(c.id) ? "" : "on";
    li.style.setProperty("--c", c.color);
    li.innerHTML = `<span class="cal-check"></span><span class="cal-name"></span>${c.writable ? "" : '<span class="cal-ro">보기</span>'}`;
    li.querySelector(".cal-name").textContent = c.name;
    li.title = c.name;
    li.onclick = () => {
      hidden.has(c.id) ? hidden.delete(c.id) : hidden.add(c.id);
      store("hidden", [...hidden]);
      renderCalendarList();
      calendar.refetchEvents();
      loadToday();
    };
    ul.appendChild(li);
  });
}

/* ---------- events ---------- */
function toFc(e) {
  const cal = calById(e.calendarId) || {};
  const color = colorOf(e);
  return {
    id: `${e.calendarId}|${e.id}`,
    title: e.title,
    start: e.start,
    end: e.end,
    allDay: e.allDay,
    editable: !!cal.writable,
    display: "block", // timed events are coloured bars in month view too (like all-day ones)
    backgroundColor: `color-mix(in srgb, ${color} var(--ev-mix), var(--ev-base))`,
    borderColor: color,
    textColor: "var(--ev-text)",
    extendedProps: { ...e, project: window.Workspace ? Workspace.canonical(e.project) : e.project, googleId: e.id },
  };
}
/* ---------- event cache: one wide pull (1 year back – 2 years ahead), then only what changed ----------
   kept in this computer's webview storage, so the next start shows the last copy right away */
const EvCache = (() => {
  const BACK = 365, AHEAD = 730, STALE = 2 * 60 * 1000;
  let win = null, cals = new Set(), syncedAt = 0, map = new Map(), full = null, pulling = null;
  const k = (e) => e.calendarId + "|" + e.id;
  const at = (s) => (s && s.length === 10 ? new Date(s + "T00:00:00") : new Date(s));
  // the saved copy is read on first use (by then we know whether this is the real app or the demo preview)
  let loaded = false;
  const load = () => {
    if (loaded) return;
    loaded = true;
    if (demo) return;
    try {
      const c = JSON.parse(localStorage.getItem("evCache") || "null");
      if (c && c.v === 2) { win = { min: new Date(c.min), max: new Date(c.max) }; cals = new Set(c.cals); syncedAt = c.syncedAt; c.list.forEach((e) => map.set(k(e), e)); }
    } catch { /* a broken copy is just rebuilt */ }
  };
  let saveT = null;
  const save = () => {
    if (demo || !win) return;
    clearTimeout(saveT);
    saveT = setTimeout(() => {
      try { localStorage.setItem("evCache", JSON.stringify({ v: 2, min: win.min.toISOString(), max: win.max.toISOString(), cals: [...cals], syncedAt, list: [...map.values()] })); }
      catch { localStorage.removeItem("evCache"); }
    }, 300);
  };
  const wanted = () => { const t = startOfDay(new Date()); return { min: addDays(t, -BACK), max: addDays(t, AHEAD) }; };
  // whole window for calendars not cached yet
  const drifted = () => !win || Math.abs(win.min - wanted().min) > 30 * 86400000;
  async function pullFull(ids) {
    const fresh = drifted(), range = fresh ? wanted() : win;
    if (fresh) ids = [...new Set([...cals, ...ids])]; // a new window: pull every cached calendar again
    const started = Date.now();
    const list = await call("list_events", ids, isoLocal(range.min), isoLocal(range.max));
    if (fresh) { map = new Map(); cals = new Set(); }
    const had = cals.size;
    win = range;
    const mine = new Set(ids);
    [...map.keys()].forEach((key) => { if (mine.has(key.slice(0, key.indexOf("|")))) map.delete(key); });
    list.forEach((e) => map.set(k(e), e));
    ids.forEach((id) => cals.add(id));
    if (!had) syncedAt = started; // adding one more calendar keeps the others' change point
    save();
  }
  // changes since the last sync (2 min overlap against clock drift)
  async function pullChanges() {
    if (!win || !cals.size) return false;
    const since = new Date(syncedAt - 2 * 60 * 1000).toISOString();
    const started = Date.now();
    const r = await call("list_changes", [...cals], isoLocal(win.min), isoLocal(win.max), since);
    let changed = false;
    (r.removed || []).forEach((x) => { if (map.delete(x.calendarId + "|" + x.id)) changed = true; });
    (r.events || []).forEach((e) => { const old = map.get(k(e)); if (!old || JSON.stringify(old) !== JSON.stringify(e)) { map.set(k(e), e); changed = true; } });
    syncedAt = started;
    save();
    return changed;
  }
  function covers(ids, min, max) {
    return win && ids.every((id) => cals.has(id)) && at(min) >= win.min && at(max) <= win.max;
  }
  function pick(ids, min, max) {
    const a = at(min), b = at(max), want = new Set(ids);
    return [...map.values()].filter((e) => want.has(e.calendarId) && at(e.end || e.start) > a && at(e.start) < b);
  }
  // refresh in the background; when something changed, redraw every view that shows events
  function refreshSoon(force) {
    if (pulling || (!force && Date.now() - syncedAt < STALE)) return pulling;
    pulling = pullChanges()
      // if Google refuses the "changes only" request, pull the whole window again instead
      .catch(() => pullFull([...cals]).then(() => { syncedAt = Date.now(); save(); return true; }))
      .then((changed) => { if (changed) redrawAll(); return changed; })
      .catch(() => false)
      .finally(() => { pulling = null; });
    return pulling;
  }
  function redrawAll() {
    if (typeof calendar !== "undefined" && calendar) calendar.refetchEvents();
    loadToday();
    if (window.Workspace) Workspace.refresh();
  }
  return {
    async list(ids, min, max) {
      if (!ids.length) return [];
      load();
      const direct =() => call("list_events", ids, typeof min === "string" ? min : isoLocal(min), typeof max === "string" ? max : isoLocal(max));
      const w = wanted();
      // far outside the kept window → ask Google for just that range
      if (at(max) > w.max || at(min) < w.min) return direct();
      while (drifted() || ids.some((id) => !cals.has(id))) {
        if (!full) full = pullFull(drifted() ? ids : ids.filter((id) => !cals.has(id))).finally(() => { full = null; });
        await full;
      }
      refreshSoon(false);
      return covers(ids, min, max) ? pick(ids, min, max) : direct();
    },
    // after the app itself creates / edits / deletes: show it at once, then check Google in the background
    // (put = the event Google sent back; removed = the copy to drop)
    changed(removed, put) {
      if (removed) map.delete(removed.calendarId + "|" + removed.id);
      if (put && put.id && win && cals.has(put.calendarId)) map.set(k(put), put);
      save();
      const bg = new Promise((res) => setTimeout(res, 150)).then(() => refreshSoon(true));
      bg.catch(() => {});
      return Promise.resolve();
    },
    sync: () => refreshSoon(true),
    // take these calendars again from Google (a repeating event was made / changed: many days at once)
    async reload(ids) { load(); ids = ids.filter((id) => cals.has(id)); if (ids.length) await pullFull(ids); },
    clear() { win = null; cals = new Set(); map = new Map(); syncedAt = 0; localStorage.removeItem("evCache"); },
  };
})();
// every screen asks through here, so they all share the same copy
const listEvents = (ids, min, max) => EvCache.list(ids, min, max);
setInterval(() => { if (!document.hidden) EvCache.sync(); }, 5 * 60 * 1000);

// what the calendar shows, each on/off: ev = Google events, todo = to-dos and project due dates, log = records
const calLayers = (() => {
  const s = store("calLayers");
  if (s && typeof s === "object") return { ev: s.ev !== false, todo: s.todo !== false, log: s.log !== false };
  const old = store("calMode"); // all | events | todos
  return { ev: old !== "todos", todo: old !== "events", log: old !== "events" };
})();
const layerOn = (kind) => (kind === "proj" || kind === "ms" ? calLayers.todo : !!calLayers[kind || "ev"]);
// app items (to-dos, records, project due dates) for a range, only the layers that are on
const localItems = (start, end) => (window.Workspace && Workspace.calendarItems ? Workspace.calendarItems(start, end).filter((x) => layerOn(x.extendedProps.kind)) : []);
async function fetchEvents(info, success, failure) {
  if (!calLayers.ev) { success([]); return; }
  setSync("busy", "불러오는 중…");
  try {
    const ids = visibleIds();
    const list = ids.length ? await listEvents(ids, info.startStr, info.endStr) : [];
    rememberProjects(list.map((e) => e.project));
    success(list.map(toFc));
    setSync("ok");
  } catch (e) {
    failure(e); setSync("err", "동기화 실패"); toast(e.message, true);
  }
}
function payloadFromFc(ev) {
  const p = ev.extendedProps;
  let start = ev.start, end = ev.end;
  if (ev.allDay) {
    end = end || addDays(start, 1);
    return { ...p, id: p.googleId, title: ev.title, allDay: true, start: ymd(start), end: ymd(end), timeZone: TZ };
  }
  end = end || new Date(start.getTime() + 60 * 60 * 1000);
  return { ...p, id: p.googleId, title: ev.title, allDay: false, start: isoLocal(start), end: isoLocal(end), timeZone: TZ };
}
async function onMoved(info) {
  setSync("busy", "저장 중…");
  try {
    const saved = await call("update_event", payloadFromFc(info.event));
    await EvCache.changed(null, saved).catch(() => {});
    setSync("ok"); toast("일정을 옮겼어요"); loadToday();
  } catch (e) { info.revert(); setSync("err", "저장 실패"); toast(e.message, true); }
}

/* ---------- today agenda ---------- */
async function loadToday() {
  const ul = $("todayList");
  const t0 = startOfDay(new Date());
  $("todayLabel").textContent = t0.toLocaleDateString("ko-KR", { month: "long", day: "numeric", weekday: "short" });
  try {
    const ids = visibleIds();
    const list = ids.length && calLayers.ev ? await listEvents(ids, isoLocal(t0), isoLocal(addDays(t0, 1))) : [];
    // today's open to-dos and records sit between the events, in time order (date-only ones on top)
    localItems(t0, addDays(t0, 1)).filter((x) => x.extendedProps.kind !== "proj" && !x.classNames.includes("done"))
      .forEach((x) => list.push({ item: x, allDay: x.allDay !== false, title: x.title, start: x.allDay === false ? isoLocal(x.start) : ymd(t0), end: x.allDay === false ? isoLocal(x.end) : ymd(t0), project: x.extendedProps.project }));
    list.sort((a, b) => (a.allDay === b.allDay ? a.start.localeCompare(b.start) : a.allDay ? -1 : 1));
    ul.innerHTML = "";
    if (!list.length) { ul.innerHTML = '<li class="empty">오늘은 일정이 없어요 ☕</li>'; return; }
    const fmt = (s) => hm(new Date(s));
    list.forEach((e) => {
      const li = document.createElement("li");
      if (e.item) {
        const x = e.item.extendedProps, isLog = x.kind === "log";
        li.className = "a-todo" + (isLog ? " a-log" : "");
        li.style.setProperty("--c", x.color);
        li.innerHTML = '<div class="a-time"></div><div class="a-title"></div>';
        li.querySelector(".a-time").textContent = `${isLog ? "✔️ 기록" : "☐ 할 일"}${e.allDay || isLog ? "" : " · " + fmt(e.start)}`; // a record's time shows only in the calendar
        li.querySelector(".a-title").textContent = e.title + (e.project ? ` · ${e.project}` : "");
        li.onclick = () => Workspace.calItemAction(x, "open");
        ul.appendChild(li);
        return;
      }
      li.style.setProperty("--c", colorOf(e));
      li.innerHTML = '<div class="a-time"></div><div class="a-title"></div>';
      li.querySelector(".a-time").textContent = e.allDay ? "종일" : `${fmt(e.start)} – ${fmt(e.end)}`;
      li.querySelector(".a-title").textContent = e.title + (e.project ? ` · ${e.project}` : "");
      li.onclick = () => openEditor({ ...e, start: new Date(e.allDay ? e.start + "T00:00" : e.start), end: new Date(e.allDay ? e.end + "T00:00" : e.end) });
      ul.appendChild(li);
    });
  } catch { /* the main fetch already reports errors */ }
}

/* ---------- mini calendar ---------- */
function renderMini() {
  const box = $("mini");
  const y = miniMonth.getFullYear(), m = miniMonth.getMonth();
  const first = new Date(y, m, 1);
  const gridStart = addDays(first, -first.getDay());
  const today = ymd(new Date());
  const view = calendar ? calendar.view : null;
  const rs = view ? view.activeStart : null, re = view ? view.activeEnd : null;
  let html = `<div class="mini-head"><button data-m="-1">‹</button><span class="m-title">${y}년 ${m + 1}월</span><button data-m="1">›</button></div><div class="mini-grid">`;
  ["일", "월", "화", "수", "목", "금", "토"].forEach((d) => (html += `<div class="dow">${d}</div>`));
  for (let i = 0; i < 42; i++) {
    const d = addDays(gridStart, i);
    const cls = ["d"];
    if (d.getMonth() !== m) cls.push("out");
    if (d.getDay() === 0) cls.push("sun");
    if (d.getDay() === 6) cls.push("sat");
    const onCal = !window.Workspace || Workspace.tab === "calendar";
    if (onCal && view && view.type !== "dayGridMonth" && d >= rs && d < re) cls.push("in-range");
    if (ymd(d) === today) cls.push("today");
    // journal tab: show the selected day and days with an entry / spending
    const info = window.Workspace && Workspace.miniInfo ? Workspace.miniInfo(ymd(d)) : null;
    let marks = "";
    if (info && info.diary) {
      // 일기: number on top, the main emotion's color as a dot in the middle, 컨디션 stars along the bottom
      cls.push("dcell");
      if (info.sel) cls.push("jsel");
      marks = `<i class="dc-mood"${info.color ? ` style="--mc:${info.color}"` : ""}></i><span class="dc-cond">${info.cond ? "★".repeat(info.cond) : ""}</span>`;
    } else if (info) {
      if (info.sel) cls.push("jsel");
      if (info.color) cls.push("mood");
      if (info.has || info.spent) marks = `<span class="mk">${info.has ? '<i class="mk-j"></i>' : ""}${info.spent ? '<i class="mk-s"></i>' : ""}</span>`;
      if (info.dots && info.dots.length) marks = `<span class="mk mk-memo">${info.dots.map((c) => `<i style="--c:${c}"></i>`).join("")}</span>`;
    }
    const tip = info && info.tip ? ` title="${info.tip.replace(/"/g, "&quot;")}"` : "";
    html += info && info.diary
      ? `<div class="${cls.join(" ")}" data-d="${ymd(d)}"${tip}><span class="dc-n">${d.getDate()}</span>${marks}</div>`
      : `<div class="${cls.join(" ")}" data-d="${ymd(d)}"${info && info.color ? ` style="--mc:${info.color}"` : ""}${tip}>${d.getDate()}${marks}</div>`;
  }
  box.innerHTML = html + "</div>";

  box.querySelectorAll("[data-m]").forEach((b) => (b.onclick = () => { miniMonth.setMonth(miniMonth.getMonth() + Number(b.dataset.m)); renderMini(); }));
  box.querySelectorAll("[data-d]").forEach((c) => (c.onclick = () => (window.Workspace ? Workspace.onMiniDate(c.dataset.d) : calendar.gotoDate(c.dataset.d))));
}

/* ---------- editor ---------- */
let editing = null;
let chosenColor = null;
function renderSwatches(calId) {
  const box = $("fColors");
  const calColor = (calById(calId) || {}).color || "#4f8cff";
  box.innerHTML = "";
  const add = (id, color, title) => {
    const s = document.createElement("button");
    s.type = "button";
    s.className = "swatch" + (id === null ? " default" : "") + (chosenColor === id ? " sel" : "");
    s.style.setProperty("--c", color);
    s.title = title;
    s.onclick = () => { chosenColor = id; renderSwatches($("fCalendar").value); };
    box.appendChild(s);
  };
  add(null, calColor, "캘린더 기본색 (이 캘린더의 색을 그대로 써요)");
  const names = { 1: "라벤더", 2: "세이지", 3: "포도", 4: "플라밍고", 5: "바나나", 6: "귤", 7: "공작", 8: "흑연", 9: "블루베리", 10: "바질", 11: "토마토" };
  Object.entries(GOOGLE_COLORS).forEach(([id, c]) => add(id, c, names[id] || ""));
  $("modalBar").style.background = chosenColor ? GOOGLE_COLORS[chosenColor] : calColor;
}
// the editor makes a Google event, an app to-do or a record; an existing record opens in "기록" mode
let editKind = "event";
const KIND_TEXT = {
  event: { ph: "제목 추가", allDay: "종일", save: "저장" },
  todo: { ph: "할 일 추가", allDay: "시간 없이", save: "할 일 추가" },
  log: { ph: "기록", allDay: "시간 없이", save: "기록 저장" },
};
function setEditKind(k) {
  editKind = k;
  const f = $("eventForm");
  ["event", "todo", "log"].forEach((x) => f.classList.toggle("kind-" + x, x === k));
  document.querySelectorAll("#fKind button").forEach((b) => b.classList.toggle("active", b.dataset.k === k));
  $("fDoneWrap").classList.toggle("hidden", !(editing && editing.todoRef && k === "todo"));
  $("fTitle").placeholder = KIND_TEXT[k].ph;
  $("fAllDayLbl").textContent = KIND_TEXT[k].allDay;
  document.querySelector(".time-grid .lbl").textContent = k === "event" ? "시작" : "날짜";
  if (!$("saveBtn").disabled) $("saveBtn").textContent = editing && (editing.logRef || editing.todoRef) ? "저장" : KIND_TEXT[k].save;
  $("fDesc").placeholder = k === "event" ? "설명 추가" : k === "log" ? "기록 메모 (선택)" : "할 일 메모 (선택)";
  if (k === "event") renderSwatches($("fCalendar").value);
  else $("modalBar").style.background = k === "log" ? "var(--text-3)" : "var(--accent)";
}
function openLogEditor(l) {
  const start = new Date(`${l.date}T${l.time || "00:00"}`);
  let end = l.time && l.endTime ? new Date(`${l.date}T${l.endTime}`) : new Date(start.getTime() + (l.time ? 30 : 24 * 60) * 60000);
  openEditor({ logRef: l.id, title: l.title, start, end: l.time ? end : addDays(start, 1), allDay: !l.time, project: window.Workspace ? Workspace.projectName(l.projectId) : "", description: l.memo || "" });
}
// an app to-do opens in the same editor (할 일 mode), so it's edited right in the calendar tab
function openTodoEditor(t) {
  const start = new Date(`${t.due || ymd(new Date())}T${t.time || "00:00"}`);
  const end = t.time && t.endTime ? new Date(`${t.due}T${t.endTime}`) : new Date(start.getTime() + (t.time ? 30 : 24 * 60) * 60000);
  openEditor({ todoRef: t.id, done: !!t.done, title: t.title, start, end: t.time ? end : addDays(start, 1), allDay: !t.time, project: window.Workspace ? Workspace.projectName(t.projectId) : "", description: t.memo || "" });
}
// calendar day headers: 12.16 (수) — no dot after the day
const mdHead = (a) => `${String(a.date.month + 1).padStart(2, "0")}.${String(a.date.day).padStart(2, "0")} (${"일월화수목금토"[a.date.marker.getUTCDay()]})`;
// editor Tab order: 제목 → 일정 → 할 일 → 기록 (each switches the kind as it's reached) → 종일 … the rest as usual; Shift+Tab goes back
document.addEventListener("keydown", (e) => {
  if (e.key !== "Tab" || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
  if ($("modalOverlay").classList.contains("hidden") || $("fKind").classList.contains("hidden")) return;
  const kinds = [...document.querySelectorAll("#fKind button")].filter((b) => !b.classList.contains("hidden"));
  if (kinds.length < 2) return;
  const a = document.activeElement, i = kinds.indexOf(a);
  const go = (b) => { e.preventDefault(); b.focus(); setEditKind(b.dataset.k); };
  if (a === $("fTitle") && !e.shiftKey) return go(kinds[0]);
  if (i < 0) return;
  if (e.shiftKey) { e.preventDefault(); return i > 0 ? go(kinds[i - 1]) : $("fTitle").focus(); }
  if (i < kinds.length - 1) return go(kinds[i + 1]);
  // after the last kind: the first field after the title
  const fields = [...$("eventForm").querySelectorAll("input:not([type=hidden]), button, select, textarea, [tabindex]:not([tabindex='-1'])")]
    .filter((x) => !x.disabled && x.offsetParent && !kinds.includes(x) && (x.compareDocumentPosition($("fTitle")) & Node.DOCUMENT_POSITION_PRECEDING));
  if (fields[0]) { e.preventDefault(); fields[0].focus(); }
});
function openEditor(data) {
  editing = data;
  const isNew = !data.googleId && !data.id && !data.logRef && !data.todoRef;
  const writable = calendars.filter((c) => c.writable);
  const sel = $("fCalendar");
  sel.innerHTML = "";
  const options = isNew ? writable : calendars;
  options.forEach((c) => {
    const o = document.createElement("option");
    o.value = c.id; o.textContent = c.name; sel.appendChild(o);
  });
  const defaultCal = (writable.find((c) => c.primary) || writable[0] || {}).id;
  sel.value = data.calendarId || defaultCal;
  const cal = calById(sel.value) || {};
  const localRef = data.logRef || data.todoRef;
  const readOnly = !isNew && !localRef && !cal.writable;

  $("fTitle").value = isNew ? "" : data.title || "";
  $("fAllDay").checked = !!data.allDay;
  const start = data.start, end = data.end || new Date(start.getTime() + 3600000);
  const shownEnd = data.allDay ? addDays(end, -1) : end;
  $("fStartDate").value = ymd(start);
  $("fEndDate").value = ymd(shownEnd < start ? start : shownEnd);
  $("fStartTime").value = data.allDay ? "09:00" : hm(start);
  $("fEndTime").value = data.allDay ? "10:00" : hm(end);
  $("fProject").value = data.project || "";
  $("fDesc").value = data.description || "";
  $("fRepeat").value = "";
  resetEditorExtras(isNew);
  chosenColor = data.colorId ? String(data.colorId) : null;
  renderSwatches(sel.value);
  syncAllDay();

  document.querySelectorAll(".del-confirm").forEach((b) => b._restore && b._restore()); // put a pending [삭제][취소] back to its button
  $("deleteBtn").classList.toggle("hidden", isNew || readOnly);
  $("deleteBtn").textContent = "삭제";
  const link = $("openGoogle");
  link.classList.toggle("hidden", isNew || !data.htmlLink);
  if (data.htmlLink) link.href = data.htmlLink;
  $("recurNote").classList.toggle("hidden", !data.recurring);
  $("saveBtn").disabled = readOnly;
  $("saveBtn").textContent = readOnly ? "읽기 전용" : "저장";
  ["fTitle", "fAllDay", "fStartDateBtn", "fEndDateBtn", "fStartTime", "fEndTime", "fProject", "fDesc", "fCalendar"].forEach((id) => ($(id).disabled = readOnly));
  closePick(); paintCalPick();
  // kind picker for something new; an existing 할 일 / 기록 can switch between the two (not into a Google event)
  $("fKind").classList.toggle("hidden", !isNew && !localRef);
  document.querySelector('#fKind [data-k="event"]').classList.toggle("hidden", !!localRef);
  if (localRef) { $("deleteBtn").classList.remove("hidden"); link.classList.add("hidden"); $("recurNote").classList.add("hidden"); }
  $("fDoneWrap").classList.toggle("hidden", !data.todoRef);
  $("fDone").checked = !!data.done;
  $("openInProj").classList.toggle("hidden", !localRef);
  $("openInMemo").classList.toggle("hidden", !localRef);
  $("openInMemoSub").textContent = data.logRef ? "이 기록 메모 열기" : "이 할 일 메모 열기";
  $("openInProjSub").textContent = data.project || "할 일 목록에서 보기";
  setEditKind(data.logRef ? "log" : data.todoRef ? "todo" : isNew && data.kind ? data.kind : "event");
  // an event that doesn't repeat yet can be made repeating later (a day of a series keeps 이 일정만 / 이후 / 전체)
  if (!isNew && !localRef && !readOnly && !data.recurring && !data.recurringEventId) $("fRepeatHolder").classList.remove("hidden");
  if (data.todoRef) {
    // a to-do can be made repeating later too (its next one appears when it's checked)
    const t = window.Workspace && Workspace.todoById(data.todoRef);
    $("fRepeatHolder").classList.remove("hidden");
    if (t && t.repeat) setRepeatValue(t.repeat);
  }

  $("modalOverlay").classList.remove("hidden");
  setTimeout(() => $("fTitle").focus(), 30);
}
function closeEditor() {
  closePopup(); closePick();
  $("modalOverlay").classList.add("hidden");
  editing = null;
  if (calendar) calendar.unselect();
}
function syncAllDay() {
  document.querySelector(".time-grid").classList.toggle("all-day", $("fAllDay").checked);
}
// 할 일 / 기록 from the editor: one day, an optional start–end time, project and memo
function saveLocalItem() {
  if (!window.Workspace) return;
  const title = $("fTitle").value.trim();
  if (!title) { $("fTitle").focus(); return toast("제목을 적어 주세요", true); }
  const date = $("fStartDate").value || ymd(new Date());
  // to-dos and records keep one time (no end)
  const time = $("fAllDay").checked ? null : normTime($("fStartTime").value) || null;
  const existing = editing.logRef ? Workspace.logById(editing.logRef) : editing.todoRef ? Workspace.todoById(editing.todoRef) : null;
  // an item made with an end time (by dragging) keeps it while its start stays the same
  const endTime = existing && time && existing.time === time && (existing.date || existing.due) === date ? existing.endTime || null : null;
  const d = { title, date, time, endTime, project: $("fProject").value.trim(), memo: $("fDesc").value };
  if (editing.todoRef && editKind === "todo") d.done = $("fDone").checked;
  if (editKind === "todo") {
    // 반복: like an event's rule; a weekly rule that skips the picked day starts on its first day
    const rc = $("repCustom");
    if (rc && !rc.classList.contains("hidden") && rc._apply) rc._apply();
    d.repeat = $("fRepeat").value || null;
    if (d.repeat && (!existing || existing.repeat !== d.repeat)) d.date = ymd(addDays(parseKey(d.date), firstRuleDay(d.repeat, d.date)));
  }
  // 할 일 ⇄ 기록 picked in the editor: move it to the other list first, then save the fields
  const was = editing.logRef ? "log" : editing.todoRef ? "todo" : null;
  const swapped = was && existing && was !== editKind;
  Workspace.saveItem(editKind, d, swapped ? Workspace.convertItem(was, existing) : existing);
  rememberProjects([d.project]);
  closeEditor();
  if (calendar) calendar.refetchEvents();
  if (Workspace.calMemoOn) { Workspace.renderCalMemo(); renderMini(); } // a memo added / changed shows in 📄 메모 at once
  loadToday();
  toast(swapped ? (editKind === "log" ? "기록으로 바꿨어요" : "할 일로 바꿨어요") : editKind === "log" ? (existing ? "기록을 고쳤어요" : "기록했어요") : existing ? "할 일을 고쳤어요" : "할 일을 추가했어요");
}
async function saveEditor(ev) {
  ev.preventDefault();
  if (!editing || $("saveBtn").disabled) return;
  if (editKind !== "event") return saveLocalItem();
  const isNewEv = !editing.googleId && !editing.id;
  // a new event, or one that doesn't repeat yet, can get a rule here
  const canRepeat = isNewEv || !$("fRepeatHolder").classList.contains("hidden");
  // 맞춤 반복 still open: what's picked there counts, as if 적용 was pressed
  const rc = $("repCustom");
  if (canRepeat && rc && !rc.classList.contains("hidden") && rc._apply) rc._apply();
  // a weekly rule that skips the start day: start on its first day (Google would add the start day too)
  if (canRepeat && $("fRepeat").value) {
    const shift = firstRuleDay($("fRepeat").value, $("fStartDate").value);
    if (shift) {
      const s0 = $("fStartDate").value, e0 = $("fEndDate").value || s0;
      $("fStartDate").value = ymd(addDays(parseKey(s0), shift));
      $("fEndDate").value = ymd(addDays(parseKey(e0), shift));
    }
  }
  const allDay = $("fAllDay").checked;
  const sd = $("fStartDate").value, ed = $("fEndDate").value || sd;
  if (!sd) return toast("시작 날짜를 입력해 주세요", true);
  let start, end;
  if (allDay) {
    start = sd;
    end = ymd(addDays(new Date((ed < sd ? sd : ed) + "T00:00"), 1));
  } else {
    const s = new Date(`${sd}T${normTime($("fStartTime").value) || "09:00"}`);
    let e = new Date(`${ed}T${normTime($("fEndTime").value) || "10:00"}`);
    if (!(e > s)) e = new Date(s.getTime() + 3600000);
    start = isoLocal(s); end = isoLocal(e);
  }
  const isNew = isNewEv;
  const payload = {
    id: editing.googleId || editing.id,
    calendarId: $("fCalendar").value,
    originalCalendarId: editing.calendarId,
    title: $("fTitle").value.trim() || "(제목 없음)",
    allDay, start, end, timeZone: TZ,
    location: editing.location || "",
    project: $("fProject").value.trim(),
    description: $("fDesc").value,
    colorId: chosenColor,
    recurrence: canRepeat ? $("fRepeat").value : "",
    recurringEventId: editing.recurringEventId || null,
    originalStart: editing.originalStart || null,
  };
  // a day of a repeating event: this one / this and following / all, like Google Calendar
  const scope = !isNew && isSeriesDay(editing) ? await askScope("save") : "one";
  if (!scope) return;
  $("saveBtn").disabled = true;
  $("saveBtn").textContent = "저장 중…";
  setSync("busy", "저장 중…");
  try {
    const saved = scope === "one" ? await call(isNew ? "create_event" : "update_event", payload) : await call("update_event_scope", payload, scope);
    if (scope !== "one" || payload.recurrence) {
      // many days at once (a new repeating event, or a series changed): take those calendars again from Google
      await EvCache.reload([...new Set([payload.calendarId, payload.originalCalendarId].filter(Boolean))]).catch(() => EvCache.sync());
    } else {
      // moved to another calendar: drop the copy under the old one right away
      const movedFrom = !isNew && payload.originalCalendarId && payload.originalCalendarId !== payload.calendarId ? { calendarId: payload.originalCalendarId, id: payload.id } : null;
      await EvCache.changed(movedFrom, saved).catch(() => {});
    }
    setSync("ok");
    rememberProjects([payload.project]);
    if (window.Workspace) { Workspace.ensureProject(payload.project); Workspace.refresh(); }
    closeEditor();
    calendar.refetchEvents();
    loadToday();
    toast(isNew ? "일정을 추가했어요" : scope === "all" ? "반복 일정 전체를 수정했어요" : scope === "following" ? "이 일정부터 이후 반복 일정을 수정했어요" : "일정을 수정했어요");
  } catch (e) { setSync("err", "저장 실패"); toast(e.message, true); }
  finally { $("saveBtn").disabled = false; $("saveBtn").textContent = "저장"; }
}
// two-step delete: the button turns into [삭제] (red) [취소] (gray); nothing chosen within 5s or a click elsewhere → back
function armDelete(btn, onYes, yesLabel = "삭제") {
  if (!btn || !btn.isConnected) return;
  const box = document.createElement("span");
  box.className = "del-confirm";
  box.innerHTML = '<button type="button" class="dc-yes"></button><button type="button" class="dc-no">취소</button>';
  box.querySelector(".dc-yes").textContent = yesLabel;
  let timer = null;
  const away = (e) => { if (!box.contains(e.target)) restore(); };
  const restore = () => { clearTimeout(timer); document.removeEventListener("mousedown", away, true); if (box.isConnected) box.replaceWith(btn); };
  box.querySelector(".dc-yes").onclick = (e) => { e.stopPropagation(); e.preventDefault(); restore(); onYes(); };
  box.querySelector(".dc-no").onclick = (e) => { e.stopPropagation(); e.preventDefault(); restore(); };
  box._restore = restore;
  btn.replaceWith(box);
  box.querySelector(".dc-no").focus();
  timer = setTimeout(restore, 5000);
  setTimeout(() => document.addEventListener("mousedown", away, true), 0);
}
// a day of a repeating Google event (not an app to-do / memo)
const isSeriesDay = (d) => !!(d && !d.logRef && !d.todoRef && d.recurring && d.recurringEventId);
const SCOPES = [["one", "이 일정"], ["following", "이 일정 및 향후 일정"], ["all", "모든 일정"]];
// asks which days of a repeating event to save / delete → "one" | "following" | "all" | null (취소)
function askScope(kind) {
  return new Promise((done) => {
    const box = document.createElement("div");
    box.className = "scope-overlay";
    box.innerHTML = `<div class="scope-card" role="dialog" aria-modal="true"><div class="scope-title">반복 일정 ${kind === "delete" ? "삭제" : "수정"}</div>
      <div class="scope-opts">${SCOPES.map(([v, l], i) => `<label class="scope-opt"><input type="radio" name="scopePick" value="${v}"${i ? "" : " checked"}><span>${l}</span></label>`).join("")}</div>
      <div class="scope-foot"><button type="button" class="btn-ghost small scope-no">취소</button><button type="button" class="${kind === "delete" ? "btn-danger" : "btn-primary"} small scope-yes">${kind === "delete" ? "삭제" : "확인"}</button></div></div>`;
    const finish = (v) => { window.removeEventListener("keydown", key, true); box.remove(); done(v); };
    const key = (e) => {
      if (e.key === "Escape") { e.stopImmediatePropagation(); e.preventDefault(); finish(null); }
      else if (e.key === "Enter") { e.stopImmediatePropagation(); e.preventDefault(); finish(box.querySelector("input:checked").value); }
    };
    box.querySelector(".scope-no").onclick = () => finish(null);
    box.querySelector(".scope-yes").onclick = () => finish(box.querySelector("input:checked").value);
    box.onmousedown = (e) => { if (e.target === box) finish(null); };
    window.addEventListener("keydown", key, true);
    document.body.appendChild(box);
    box.querySelector(".scope-yes").focus();
  });
}
async function deleteEditing() {
  if (!isSeriesDay(editing)) return armDelete($("deleteBtn"), reallyDeleteEditing);
  const scope = await askScope("delete");
  if (scope) reallyDeleteEditing(scope);
}
async function reallyDeleteEditing(scope = "one") {
  if (editing && editing.logRef) {
    const l = window.Workspace && Workspace.logById(editing.logRef);
    if (l) Workspace.deleteLog(l);
    closeEditor(); if (calendar) calendar.refetchEvents(); loadToday();
    if (Workspace.calMemoOn) { Workspace.renderCalMemo(); renderMini(); }
    return toast("기록을 삭제했어요");
  }
  if (editing && editing.todoRef) {
    const t = window.Workspace && Workspace.todoById(editing.todoRef);
    if (t) Workspace.deleteTodo(t);
    closeEditor(); if (calendar) calendar.refetchEvents(); loadToday();
    if (Workspace.calMemoOn) { Workspace.renderCalMemo(); renderMini(); }
    return toast("할 일을 삭제했어요");
  }
  setSync("busy", "삭제 중…");
  try {
    const id = editing.googleId || editing.id, cal = editing.calendarId;
    if (scope === "one") await call("delete_event", cal, id);
    else await call("delete_event_scope", cal, id, scope, editing.recurringEventId, editing.originalStart);
    await EvCache.changed({ calendarId: cal, id }).catch(() => {});
    if (scope !== "one") await EvCache.reload([cal]).catch(() => EvCache.sync()); // the other days go too: take them from Google
    setSync("ok"); closeEditor(); calendar.refetchEvents(); loadToday();
    toast(scope === "all" ? "반복 일정을 모두 삭제했어요" : scope === "following" ? "이 일정부터 이후 반복 일정을 삭제했어요" : "일정을 삭제했어요");
    if (window.Workspace) Workspace.refresh();
  } catch (e) { setSync("err", "삭제 실패"); toast(e.message, true); }
}

/* ---------- main calendar ---------- */
// 4일 view starts yesterday, so today is the second column
const fourStart = (d) => addDays(startOfDay(d || new Date()), -1);
// phone: "월" is three weeks (this week first, ‹ › one week), so each day has room to show its events
const isPhone = () => matchMedia("(max-width: 760px)").matches;
// and "목록" is a real list (one row per item, two weeks from today) — the phone's home screen
const phoneView = (v) => (isPhone()
  ? ({ dayGridMonth: "threeWeek", timeGridWeek: "threeDay", fourDay: "threeDay", agenda: "phoneList" }[v] || v)
  : ({ threeWeek: "dayGridMonth", threeDay: "fourDay", phoneList: "agenda" }[v] || v));
const baseView = (t) => ({ threeWeek: "dayGridMonth", threeDay: "fourDay", phoneList: "agenda" }[t] || t);
// the phone names two of the view buttons differently: 월 → 3주 (three weeks of day boxes), 4일 → 3일 (a time grid of at most three days)
function labelViews() {
  document.querySelector('#viewSwitch [data-view="dayGridMonth"]').textContent = isPhone() ? "3주" : "월";
  const d = document.querySelector('#viewSwitch [data-view="fourDay"]');
  d.textContent = isPhone() ? "3일" : "4일";
  d.title = isPhone() ? "3일 · 오늘부터 사흘" : "4일 (4) · 오늘은 두 번째 칸";
}
const isWebApp = () => !!(window.WebApi && WebApi.active());
function setView(view, date) {
  view = phoneView(view);
  if (view === "fourDay" && !date) date = calendar.view.type === "timeGridDay" ? addDays(calendar.getDate(), -1) : fourStart();
  if (date) calendar.changeView(view, date); else calendar.changeView(view);
  if (view === "fourDay") calendar.gotoDate(date); // the view's own "current date" must be its first day, or ‹ › drift by one
  store("view", baseView(view));
}
function goToday() {
  if (calendar.view.type === "fourDay") calendar.gotoDate(fourStart());
  else calendar.today();
}
// "‹ 2026년 12월 7일 ›": the title box has a fixed width, so the arrows never move
function viewTitle(v) {
  const s = v.currentStart, e = addDays(v.currentEnd, -1);
  const md = (d) => `${d.getMonth() + 1}월 ${d.getDate()}일`;
  if (v.type === "dayGridMonth") return `${s.getFullYear()}년 ${s.getMonth() + 1}월`;
  if (v.type === "threeWeek") return s.getMonth() === e.getMonth() ? `${md(s)} – ${e.getDate()}일` : `${md(s)} – ${md(e)}`;
  if (v.type === "timeGridDay") return `${s.getFullYear()}년 ${md(s)}`;
  if (v.type === "agenda" || v.type === "phoneList") {
    // 목록: by week number of the month (weeks start on Sunday), e.g. "12월 2–5주", "12월 5주 – 1월 3주"
    const wk = (d) => Math.ceil((d.getDate() + new Date(d.getFullYear(), d.getMonth(), 1).getDay()) / 7);
    if (s.getMonth() === e.getMonth()) return wk(s) === wk(e) ? `${s.getMonth() + 1}월 ${wk(s)}주` : `${s.getMonth() + 1}월 ${wk(s)}–${wk(e)}주`;
    return `${s.getMonth() + 1}월 ${wk(s)}주 – ${e.getMonth() + 1}월 ${wk(e)}주`;
  }
  return s.getMonth() === e.getMonth() ? `${md(s)} – ${e.getDate()}일` : `${md(s)} – ${md(e)}`;
}
function updateHeader() {
  $("title").textContent = viewTitle(calendar.view);
  document.querySelectorAll("#viewSwitch button").forEach((b) => b.classList.toggle("active", b.dataset.view === baseView(calendar.view.type)));
  const mid = new Date((calendar.view.activeStart.getTime() + calendar.view.activeEnd.getTime()) / 2);
  miniMonth = new Date(mid.getFullYear(), mid.getMonth(), 1);
  renderMini();
  const isDay = calendar.view.type === "timeGridDay";
  const side = $("daySide");
  if (side.classList.contains("hidden") === isDay) {
    side.classList.toggle("hidden", !isDay);
    $("page-calendar").classList.toggle("day-mode", isDay);
    setTimeout(() => calendar.updateSize(), 0);
  }
  if (isDay) renderDaySide();
}

/* ---------- day view: right panel (all-day events · to-dos · free time · upcoming due · tomorrow) ---------- */
let daySideT = null;
function renderDaySideSoon() { clearTimeout(daySideT); daySideT = setTimeout(renderDaySide, 60); }
async function renderDaySide() {
  if (!calendar || calendar.view.type !== "timeGridDay") return;
  const box = $("daySide");
  const day = startOfDay(calendar.getDate()), key = ymd(day), next = addDays(day, 1);
  const ids = visibleIds();
  let list = [], tom = [];
  try {
    if (calLayers.ev && ids.length) {
      [list, tom] = await Promise.all([listEvents(ids, isoLocal(day), isoLocal(next)), listEvents(ids, isoLocal(next), isoLocal(addDays(next, 1)))]);
    }
  } catch { /* the main fetch reports errors */ }
  if (calendar.view.type !== "timeGridDay" || ymd(calendar.getDate()) !== key) return;
  const W = window.Workspace;
  const items = W ? localItems(day, next) : [];
  const todos = items.filter((x) => x.extendedProps.kind === "todo");
  const projDue = items.filter((x) => x.extendedProps.kind === "proj");
  const logs = items.filter((x) => x.extendedProps.kind === "log");
  const allDay = list.filter((e) => e.allDay);
  const timed = list.filter((e) => !e.allDay).map((e) => ({ s: new Date(e.start), e: new Date(e.end) })).sort((a, b) => a.s - b.s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const dur = (m) => [Math.floor(m / 60) ? `${Math.floor(m / 60)}시간` : "", m % 60 ? `${m % 60}분` : ""].filter(Boolean).join(" ");

  // free time between 06:00 and 24:00 (from now on, for today), 30 minutes or longer
  let from = new Date(day); from.setHours(6, 0, 0, 0);
  const isToday = key === ymd(new Date());
  if (isToday) { const n = new Date(); n.setSeconds(0, 0); n.setMinutes(Math.ceil(n.getMinutes() / 10) * 10); if (n > from) from = n; }
  const gaps = [];
  let cur = from;
  timed.forEach((x) => { if (x.s - cur >= 30 * 60000) gaps.push([cur, x.s]); if (x.e > cur) cur = x.e; });
  if (next - cur >= 30 * 60000) gaps.push([cur, next]);

  const up = W && calLayers.todo ? W.upcoming(key, 7) : [];
  const tomTimed = tom.filter((e) => !e.allDay).sort((a, b) => a.start.localeCompare(b.start));
  const tomTodos = W && calLayers.todo ? W.calendarItems(next, addDays(next, 1)).filter((x) => x.extendedProps.kind === "todo" && !x.classNames.includes("done")).length : 0;

  const sec = (title, n, body, cls = "") => `<section class="ds-sec ${cls}"><div class="ds-title">${title}${n !== "" ? `<span>${n}</span>` : ""}</div>${body}</section>`;
  let html = "";
  html += sec("종일 일정", allDay.length || "", `<ul class="ds-list ds-allday">${allDay.map((e, i) => `<li class="ds-ev" data-ad="${i}" style="--c:${colorOf(e)}"><span class="ds-bar"></span><span class="ds-t">${esc(e.title)}</span></li>`).join("") || '<li class="ds-empty">없어요 · 두 번 누르면 종일 일정 추가</li>'}</ul>`, "ds-ad-sec");
  if (todos.length || projDue.length) {
    html += sec("할 일", todos.filter((x) => !x.classNames.includes("done")).length || "", `<ul class="ds-list">${todos.map((x, i) => `<li class="ds-todo${x.classNames.includes("done") ? " done" : ""}${x.classNames.includes("fail") ? " fail" : ""}" data-td="${i}" draggable="true" style="--c:${x.extendedProps.color}"><button type="button" class="ds-check" title="누를 때마다: 완료 ✓ → 실패 ✕ → 지우기"></button><span class="ds-t">${esc(x.title)}</span>${x.extendedProps.project ? `<span class="ds-proj">${esc(x.extendedProps.project)}</span>` : ""}</li>`).join("")}${projDue.map((x, i) => `<li class="ds-todo proj" data-pd="${i}" style="--c:${x.extendedProps.color}"><span class="ds-t">${esc(x.title)}</span></li>`).join("")}</ul>`);
  }
  if (logs.length) {
    html += sec("✓ 기록", logs.length, `<ul class="ds-list">${logs.map((x, i) => `<li class="ds-todo ds-log" data-lg="${i}" style="--c:${x.extendedProps.color}"><span class="ds-lmark">✓</span><span class="ds-t">${x.allDay === false ? `<b>${hm(x.start)}</b> ` : ""}${esc(x.title)}</span>${x.extendedProps.project ? `<span class="ds-proj">${esc(x.extendedProps.project)}</span>` : ""}</li>`).join("")}</ul>`);
  }
  if (gaps.length && calLayers.ev) {
    html += sec("⏱ 빈 시간", "", `<ul class="ds-list">${gaps.map(([a, b], i) => `<li class="ds-gap" data-gap="${i}"><span class="ds-range">${hm(a)} – ${b - next === 0 ? "24:00" : hm(b)}</span><span class="ds-len">${dur(Math.round((b - a) / 60000))}</span><button type="button" class="ds-plus" title="이 시간에 일정 추가">＋</button></li>`).join("")}</ul><p class="ds-hint">할 일을 여기에 끌어다 놓으면 그 시간에 일정을 잡아요</p>`);
  }
  if (up.length) {
    html += sec("⏰ 다가오는 마감 <em>7일</em>", "", `<ul class="ds-list">${up.map((x, i) => `<li class="ds-up" data-up="${i}" style="--c:${x.color}"><span class="ds-due">${esc(x.when)}</span><span class="ds-t">${esc(x.title)}</span>${x.project ? `<span class="ds-proj">${esc(x.project)}</span>` : ""}</li>`).join("")}</ul>`);
  }
  if (tomTimed.length || tomTodos || tom.length) {
    const f = tomTimed[0];
    const bits = [f ? `${hm(new Date(f.start))} ${esc(f.title)}` : tom.length ? `종일 ${tom.length}개` : "", tomTodos ? `할 일 ${tomTodos}개` : ""].filter(Boolean).join(" · ");
    html += sec("🌙 내일 미리보기", "", `<button type="button" class="ds-tom">${bits}<span>›</span></button>`);
  }
  box.innerHTML = html;

  const openEv = (e) => openEditor({ ...e, start: new Date(e.allDay ? e.start + "T00:00" : e.start), end: new Date(e.allDay ? e.end + "T00:00" : e.end) });
  box.querySelectorAll("[data-ad]").forEach((li) => (li.onclick = () => openEv(allDay[Number(li.dataset.ad)])));
  const adSec = box.querySelector(".ds-ad-sec");
  adSec.ondblclick = (e) => { if (!e.target.closest(".ds-ev")) openEditor({ start: day, end: next, allDay: true }); };
  box.querySelectorAll("[data-td]").forEach((li) => {
    const x = todos[Number(li.dataset.td)];
    li.querySelector(".ds-check").onclick = (e) => { e.stopPropagation(); W.calItemAction(x.extendedProps, "toggle"); calendar.refetchEvents(); renderDaySideSoon(); };
    li.querySelector(".ds-t").onclick = () => W.calItemAction(x.extendedProps, "open");
    li.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/daytodo", JSON.stringify({ title: x.title, project: x.extendedProps.project || "" })); e.dataTransfer.effectAllowed = "copy"; });
  });
  box.querySelectorAll("[data-lg]").forEach((li) => (li.onclick = () => W.calItemAction(logs[Number(li.dataset.lg)].extendedProps, "open")));
  box.querySelectorAll("[data-pd]").forEach((li) => (li.onclick = () => W.calItemAction(projDue[Number(li.dataset.pd)].extendedProps, "open")));
  box.querySelectorAll("[data-gap]").forEach((li) => {
    const [a, b] = gaps[Number(li.dataset.gap)];
    const make = (title, project) => {
      openEditor({ start: a, end: new Date(Math.min(b, a.getTime() + 3600000)), allDay: false, project });
      if (title) $("fTitle").value = title;
    };
    li.querySelector(".ds-plus").onclick = () => make();
    li.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("text/daytodo")) { e.preventDefault(); li.classList.add("drop"); } });
    li.addEventListener("dragleave", () => li.classList.remove("drop"));
    li.addEventListener("drop", (e) => {
      li.classList.remove("drop");
      const raw = e.dataTransfer.getData("text/daytodo");
      if (!raw) return;
      e.preventDefault();
      const t = JSON.parse(raw);
      make(t.title, t.project);
    });
  });
  box.querySelectorAll("[data-up]").forEach((li) => (li.onclick = () => W.calItemAction(up[Number(li.dataset.up)].ref, "open")));
  const tb = box.querySelector(".ds-tom");
  if (tb) tb.onclick = () => calendar.gotoDate(next);
}
function buildCalendar() {
  const savedView = store("view") === "listWeek" ? "agenda" : store("view");
  calendar = new FullCalendar.Calendar($("calendar"), {
    locale: "ko",
    initialView: isPhone() && isWebApp() ? "phoneList" : phoneView(savedView || "dayGridMonth"), // phone: opens on the list (home)
    initialDate: savedView === "fourDay" ? fourStart() : undefined,
    headerToolbar: false,
    height: "100%",
    nowIndicator: true,
    editable: true,
    selectable: true,
    selectMirror: true,
    dayMaxEvents: true,
    navLinks: true,
    allDayText: "종일",
    slotMinTime: "06:00:00",
    scrollTime: "08:00:00",
    slotDuration: "01:00:00",
    snapDuration: "00:15:00",
    views: {
      // week / 4 days: the all-day row shows at most 2 lines, the rest folds into "+N개"
      timeGridWeek: { dayHeaderFormat: mdHead, dayMaxEvents: false, dayMaxEventRows: 2, moreLinkClick: "popover" },
      fourDay: { type: "timeGrid", duration: { days: 4 }, dateIncrement: { days: 4 }, dayHeaderFormat: mdHead, dayMaxEvents: false, dayMaxEventRows: 2, moreLinkClick: "popover" },
      // day: all-day events and to-dos move to the right panel
      timeGridDay: { dayHeaderFormat: mdHead, allDaySlot: false },
      // "목록": four week rows (Sun–Sat) with every event of each day, one week per step
      agenda: { type: "dayGrid", duration: { weeks: 4 }, dateIncrement: { weeks: 1 }, dayMaxEvents: false, fixedWeekCount: false },
      // phone: three week rows from this week, one week per step
      threeWeek: { type: "dayGrid", duration: { weeks: 3 }, dateIncrement: { weeks: 1 }, dayMaxEvents: true }, // the phone's "3주"
      threeDay: { type: "timeGrid", duration: { days: 3 }, dateIncrement: { days: 3 }, dayHeaderFormat: mdHead, dayMaxEvents: false, dayMaxEventRows: 2, moreLinkClick: "popover" },
      phoneList: { type: "list", duration: { days: 14 }, dateAlignment: "day", dateIncrement: { weeks: 1 }, listDayFormat: mdHead, listDaySideFormat: false, noEventsContent: "이 기간에는 일정이 없어요" },
    },
    eventMinHeight: 20,
    slotLabelFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
    eventTimeFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
    // date numbers / week headers / "+N개" open that day in the day view (like Google Calendar)
    navLinkDayClick: (date) => setView("timeGridDay", date),
    moreLinkClick: "timeGridDay",
    eventSources: [
      { id: "g", events: fetchEvents },
      { id: "local", events: (info, ok) => ok(localItems(info.start, info.end)) },
    ],
    datesSet: updateHeader,
    eventsSet: () => { renderDaySideSoon(); if (window.Workspace && Workspace.calMemoOn) renderMini(); },
    dayCellContent: (arg) => (arg.view.type === "agenda" ? `${arg.date.getMonth() + 1}. ${arg.date.getDate()}.`
      : arg.view.type === "threeWeek" ? (arg.date.getDate() === 1 ? `${arg.date.getMonth() + 1}/1` : String(arg.date.getDate()))
      : arg.dayNumberText.replace("일", "")),
    eventClick: (info) => {
      info.jsEvent.preventDefault();
      const e = info.event, p = e.extendedProps;
      if (p.kind) return Workspace.calItemAction(p, info.jsEvent.target.closest(".ti-check") || (p.kind === "todo" && info.jsEvent.target.closest(".fc-list-event-graphic")) ? "toggle" : "open");
      openEditor({ ...p, title: e.title, start: e.start, end: e.end || (e.allDay ? addDays(e.start, 1) : new Date(e.start.getTime() + 3600000)), allDay: e.allDay });
    },
    select: (info) => {
      const allDay = info.allDay;
      let start = info.start, end = info.end;
      if (allDay && info.view.type.startsWith("timeGrid") === false && ymd(addDays(start, 1)) === ymd(end)) {
        // a single click in month view: default to a 1-hour timed event at 9:00
        start = new Date(start); start.setHours(9, 0, 0, 0);
        end = new Date(start.getTime() + 3600000);
        return openEditor({ start, end, allDay: false });
      }
      openEditor({ start, end, allDay });
    },
    eventDrop: (info) => {
      const p = info.event.extendedProps;
      const e = info.event;
      if (p.kind) return Workspace.calItemAction(p, "move", ymd(e.start), { allDay: e.allDay, start: e.start, end: e.end });
      onMoved(info);
    },
    eventResize: (info) => {
      const p = info.event.extendedProps, e = info.event;
      if (p.kind) return Workspace.calItemAction(p, "move", ymd(e.start), { allDay: e.allDay, start: e.start, end: e.end });
      onMoved(info);
    },
    eventContent: (arg) => {
      const x = arg.event.extendedProps;
      if (x.kind && arg.view.type === "phoneList") {
        // phone list: the checkbox / ✎ sits in the marker column (like an event's dot); title, then project · bundle under it
        const w = document.createElement("div");
        w.className = "pl-ev";
        const sub = [x.project, x.bundle].filter(Boolean).join(" · ");
        w.innerHTML = '<div class="pl-t"></div>' + (sub ? '<div class="pl-sub"></div>' : "");
        w.firstChild.textContent = arg.event.title;
        if (sub) w.lastChild.textContent = sub;
        return { domNodes: [w] };
      }
      if (x.kind) {
        // app to-do (checkbox) or project due date (flag)
        const w = document.createElement("div");
        w.className = "ti";
        // every row: [bar][13px slot: checkbox for a to-do, blank otherwise][time][title], so titles line up across kinds
        w.innerHTML = (x.kind === "todo" ? '<span class="ti-check" title="누를 때마다: 완료 ✓ → 실패 ✕ → 지우기"></span>' : '<span class="ti-mark"></span>') + (arg.event.allDay ? "" : '<span class="ti-time"></span>') + '<span class="ti-title"></span>';
        w.querySelector(".ti-title").textContent = arg.event.title;
        if (x.bundle) { const g = document.createElement("small"); g.className = "ti-bundle"; g.textContent = x.bundle; w.querySelector(".ti-title").appendChild(g); } // which bundle the to-do belongs to
        if (!arg.event.allDay) { w.querySelector(".ti-time").textContent = hm(arg.event.start); w.style.setProperty("--c", x.color); w.classList.add("ti-timed"); }
        return { domNodes: [w] };
      }
      const proj = x.project;
      if (arg.view.type === "phoneList") {
        // one full-width row: title, then 📁 project · 📍 place under it
        const w = document.createElement("div");
        w.className = "pl-ev";
        w.innerHTML = '<div class="pl-t"></div>' + (proj || x.location ? '<div class="pl-sub"></div>' : "");
        w.firstChild.textContent = arg.event.title;
        if (proj || x.location) w.lastChild.textContent = [proj && "📁 " + proj, x.location && "📍 " + x.location].filter(Boolean).join(" · ");
        return { domNodes: [w] };
      }
      if (!arg.view.type.startsWith("timeGrid") || arg.event.allDay) return true;
      const e = arg.event, mins = e.end ? (e.end - e.start) / 60000 : 60;
      const wrap = document.createElement("div");
      if (mins <= 30) {
        // short event: time + title on one line, cut with "…"
        wrap.className = "ev-line";
        wrap.innerHTML = '<span class="fc-event-time"></span><span class="fc-event-title"></span>';
        wrap.children[0].textContent = hm(e.start);
        wrap.children[1].textContent = e.title;
        return { domNodes: [wrap] };
      }
      wrap.innerHTML = '<div class="fc-event-time"></div><div class="fc-event-title"></div>';
      wrap.children[0].textContent = arg.timeText;
      wrap.children[1].textContent = e.title;
      // as many title lines as the box can hold (68px per hour)
      wrap.children[1].style.setProperty("--lines", String(Math.max(1, Math.floor((mins / 60 * 68 - 26) / 18))));
      if (proj && mins >= 60) { const l = document.createElement("span"); l.className = "ev-proj"; l.textContent = "📁 " + proj; wrap.appendChild(l); }
      return { domNodes: [wrap] };
    },
    eventClassNames: (arg) => (hasMemoEv(arg.event) ? ["has-memo"] : []),
    eventDidMount: (arg) => {
      const p = arg.event.extendedProps;
      if (p.kind) {
        arg.el.style.setProperty("--c", p.color);
        arg.el.title = p.kind === "todo" ? `[할 일${p.project ? " · " + p.project : ""}] ${arg.event.title}\n체크박스: 완료 · 제목: 편집`
          : p.kind === "log" ? `[기록${p.project ? " · " + p.project : ""}] ${arg.event.title}${p.time ? `\n${p.time}` : ""}\n누르면 기록을 고쳐요`
          : `${arg.event.title}\n누르면 프로젝트가 열려요`;
        return;
      }
      if (arg.view.type.startsWith("timeGrid") && !arg.event.allDay) {
        const e = arg.event;
        if (e.end && (e.end - e.start) / 60000 <= 30) arg.el.classList.add("ev-short");
        arg.el.title = `[일정 · ${(calById(p.calendarId) || {}).name || ""}] ${hm(e.start)}–${e.end ? hm(e.end) : ""} ${e.title}` + (p.project ? `\n📁 ${p.project}` : "") + (p.location ? `\n📍 ${p.location}` : "");
        return;
      }
      arg.el.title = `[일정 · ${(calById(p.calendarId) || {}).name || ""}] ` + arg.event.title + (p.project ? `\n📁 ${p.project}` : "") + (p.location ? `\n📍 ${p.location}` : "");
    },
  });
  calendar.render();
  // turning the phone / resizing across the phone width: month ⇄ three weeks
  matchMedia("(max-width: 760px)").addEventListener("change", () => {
    const t = calendar.view.type, want = phoneView(t);
    if (want !== t) setView(want, calendar.getDate());
    labelViews();
  });
  labelViews();
}

async function start(st) {
  st = st || (await call("status"));
  $("accountEmail").textContent = demo ? "디자인 미리보기 (데모)" : st.email || "Google Calendar";
  setSync("busy", "불러오는 중…");
  await loadCalendars();
  if (!calendar) buildCalendar(); else calendar.refetchEvents();
  loadToday();
  if (window.Workspace) await Workspace.init();
  setupBackNav();
  watchKeyHints();
}

/* ---------- phone / web app: the back button goes one level up; from home (calendar list) it asks before leaving ---------- */
function goHome() {
  if (window.Workspace) Workspace.showTab("calendar");
  if (calendar && calendar.view.type !== phoneView("agenda")) setView("agenda");
  if (calendar) goToday();
}
function upOne() {
  const open = (id) => $(id) && !$(id).classList.contains("hidden");
  const sc = document.querySelector(".scope-overlay:not(.exit-overlay)");
  if (sc) { const no = sc.querySelector(".scope-no"); if (no) no.click(); else sc.remove(); return true; }
  if (document.body.classList.contains("ph-dial-on") || document.body.classList.contains("ph-show-on")) { document.body.classList.remove("ph-dial-on", "ph-show-on"); return true; }
  if (popup) { closePopup(); return true; }
  if (document.querySelector(".dd-menu")) { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); document.body.click(); if (!document.querySelector(".dd-menu")) return true; document.querySelectorAll(".dd-menu").forEach((m) => m.remove()); return true; }
  if (open("modalOverlay")) { closeEditor(); return true; }
  if (window.phoneSheetOpen && phoneSheetOpen()) { phoneCloseSheets(); return true; }
  if (document.querySelector(".ph-pop, li.todo.sw-open")) { document.querySelectorAll(".ph-pop").forEach((m) => m.remove()); document.querySelectorAll("li.todo.sw-open").forEach((li) => li.classList.remove("sw-open")); return true; }
  if (document.body.classList.contains("side-open")) { document.body.classList.remove("side-open"); return true; }
  if (window.Workspace && Workspace.back && Workspace.back()) return true;
  if (window.Workspace && Workspace.tab !== "calendar") { goHome(); return true; }
  if (calendar && calendar.view.type !== phoneView("agenda")) { setView("agenda"); goToday(); return true; }
  return false; // already home
}
// a web page cannot close an installed app by itself (window.close / history.back do nothing on its first page),
// so at home the first back press saves and warns, and a second one within 2s is left to the phone, which closes the app
function armExit(rearm) {
  try { window.Workspace && Workspace.flushAll && Workspace.flushAll(); } catch (e) {}
  toast("뒤로 버튼을 한 번 더 누르면 종료돼요");
  setTimeout(rearm, 2000);
}
function setupBackNav() {
  if (!isWebApp() || setupBackNav.done) return;
  setupBackNav.done = true;
  const push = () => history.pushState({ sched: 1 }, "");
  push();
  addEventListener("popstate", () => {
    if (upOne()) return push();
    armExit(push); // no guard entry for 2s: the next back press leaves the app
  });
}

/* ---------- phone: no keyboard, so no "Enter / Ctrl+Enter" in the hints (the 저장 / 추가 buttons do it) ---------- */
const KEY_HINTS = [
  [/기록하고 Enter$/, "기록 추가"],
  [/추가하고 Enter$/, "추가"],
  [/ ?\((?:이름 쓰고|Enter 줄바꿈 · Ctrl\+Enter 저장)[^)]*\)/g, ""],
  [/ ?입력 후 Enter$/, ""],
  [/새 항목 입력 후 Enter/, "새 항목 이름"],
  [/소속 이름 입력 후 Enter/, "소속 이름"],
  [/왼쪽에 적고 Enter를 누르면/, "위에 적고 저장하면"],
  [/입력 후 날짜를 누르거나 Enter/, "입력 후 날짜를 누르면 돼요"],
  [/ ?\((?:Enter · )?Ctrl\+Enter\)/g, ""],
];
function dropKeyHints(root) {
  if (!isPhone()) return;
  const fix = (v) => KEY_HINTS.reduce((t, [re, to]) => t.replace(re, to), v);
  root.querySelectorAll("[placeholder]").forEach((el) => { const v = fix(el.placeholder); if (v !== el.placeholder) el.placeholder = v; });
  root.querySelectorAll("[title*='Enter']").forEach((el) => { const v = fix(el.title); if (v !== el.title) el.title = v; });
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.nodeValue.includes("Enter") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) });
  for (let n = w.nextNode(); n; n = w.nextNode()) { const v = fix(n.nodeValue); if (v !== n.nodeValue) n.nodeValue = v; }
}
function watchKeyHints() {
  let queued = false;
  const run = () => { queued = false; dropKeyHints(document.body); };
  new MutationObserver(() => { if (!queued && isPhone()) { queued = true; requestAnimationFrame(run); } })
    .observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["placeholder"] });
  run();
}

/* ---------- wiring ---------- */
function refreshAll() {
  if (!calendar) return;
  calendar.refetchEvents();
  loadToday();
}
document.addEventListener("DOMContentLoaded", () => {
  applyTheme(document.documentElement.dataset.theme || "dark");
  $("themeBtn").onclick = () => applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
  renderProjectList();
  // "캘린더 ▾": which Google calendars show (moved here from the sidebar)
  $("calMenuBtn").onclick = (e) => { e.stopPropagation(); $("calMenu").classList.toggle("hidden"); $("calMenuBtn").classList.toggle("active", !$("calMenu").classList.contains("hidden")); };
  document.addEventListener("mousedown", (e) => {
    if ($("calMenu").classList.contains("hidden") || e.target.closest(".cal-menu-wrap")) return;
    $("calMenu").classList.add("hidden"); $("calMenuBtn").classList.remove("active");
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("calMenu").classList.contains("hidden")) { $("calMenu").classList.add("hidden"); $("calMenuBtn").classList.remove("active"); } });

  $("todayBtn").onclick = goToday;
  $("prevBtn").onclick = () => calendar.prev();
  $("nextBtn").onclick = () => calendar.next();
  $("refreshBtn").onclick = async () => { await loadCalendars().catch((e) => toast(e.message, true)); await EvCache.sync(); refreshAll(); if (window.Workspace) Workspace.refresh(); };
  document.querySelectorAll("#viewSwitch button").forEach((b) => (b.onclick = () => setView(b.dataset.view)));
  const paintLayers = () => document.querySelectorAll("#calLayers button").forEach((b) => { const on = calLayers[b.dataset.layer]; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  paintLayers();
  document.querySelectorAll("#calLayers button").forEach((b) => (b.onclick = () => {
    calLayers[b.dataset.layer] = !calLayers[b.dataset.layer];
    store("calLayers", calLayers); paintLayers();
    if (calendar) calendar.refetchEvents();
    renderDaySideSoon(); loadToday();
  }));
  $("newEventBtn").onclick = () => {
    const s = new Date(); s.setMinutes(0, 0, 0); s.setHours(s.getHours() + 1);
    openEditor({ start: s, end: new Date(s.getTime() + 3600000), allDay: false });
  };
  $("eventForm").addEventListener("submit", saveEditor);
  $("cancelBtn").onclick = closeEditor;
  $("deleteBtn").onclick = deleteEditing;
  $("openInProj").onclick = () => {
    if (!editing || !window.Workspace) return;
    const ref = editing.todoRef ? { kind: "todo", id: editing.todoRef } : { kind: "log", id: editing.logRef };
    closeEditor();
    Workspace.openInProjects(ref.kind, ref.id);
  };
  $("openInMemo").onclick = () => {
    if (!editing || !window.Workspace) return;
    const ref = editing.todoRef ? { kind: "todo", id: editing.todoRef } : { kind: "log", id: editing.logRef };
    closeEditor();
    Workspace.openMemoOf(ref.kind, ref.id);
  };
  $("fAllDay").onchange = syncAllDay;
  document.querySelectorAll("#fKind button").forEach((b) => (b.onclick = () => { setEditKind(b.dataset.k); $("fTitle").focus(); }));
  $("fCalendar").onchange = () => renderSwatches($("fCalendar").value);
  $("modalOverlay").addEventListener("mousedown", (e) => { if (e.target.id === "modalOverlay") closeEditor(); });
  // two-step logout: [로그아웃] [취소]
  $("logoutBtn").onclick = () => armDelete($("logoutBtn"), doLogout, "로그아웃");
  window.doLogout = doLogout; // also used by the settings window
  async function doLogout() {
    if (demo) return showSetup("login"); // preview: just show the screen
    try { await call("logout"); } catch (e) { return toast(e.message, true); }
    EvCache.clear();
    if (calendar) calendar.getEvents().forEach((ev) => ev.remove());
    showSetup("login");
  };

  document.addEventListener("keydown", (e) => {
    const modalOpen = !$("modalOverlay").classList.contains("hidden");
    // Ctrl+Enter = 저장 everywhere: in any other box that belongs to a form, it sends that form
    if (!modalOpen && e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      const f = document.activeElement && document.activeElement.closest && document.activeElement.closest("form");
      if (f && f.id !== "eventForm") { e.preventDefault(); f.requestSubmit(); return; }
    }
    if (modalOpen) {
      if (e.key === "Escape") closeEditor();
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) $("eventForm").requestSubmit();
      return;
    }
    if (!calendar || ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    if (window.Workspace && ["1", "2", "3", "4"].includes(k)) return Workspace.showTab(["calendar", "projects", "memo", "journal"][Number(k) - 1]);
    if (window.Workspace && Workspace.tab !== "calendar") return;
    if (k === "t") goToday();
    else if (k === "m") setView("dayGridMonth");
    else if (k === "w") setView("timeGridWeek");
    else if (k === "4") setView("fourDay");
    else if (k === "d") setView("timeGridDay");
    else if (k === "l") setView("agenda");
    else if (k === "n") $("newEventBtn").click();
    else if (k === "r") refreshAll();
    else if (e.key === "ArrowLeft") calendar.prev();
    else if (e.key === "ArrowRight") calendar.next();
  });

  // pick up edits made on the phone
  setInterval(refreshAll, 2 * 60 * 1000);
  window.addEventListener("focus", () => { if (lastSync && Date.now() - lastSync > 30000) refreshAll(); });

  boot();
});

/* ---------- event editor: 24h time fields, themed date picker, custom repeat ---------- */
const DOWK = ["일", "월", "화", "수", "목", "금", "토"];
const DOW_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const NTH = ["첫째", "둘째", "셋째", "넷째", "다섯째"];
const parseKey = (k) => new Date(k + "T00:00");
const fmtDateKo = (k) => { const d = parseKey(k); return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}. (${DOWK[d.getDay()]})`; };

// "2015" → 20:15, "9:5" → 09:05, "9" → 09:00, "930" → 09:30
function normTime(v) {
  v = String(v || "").trim().replace(/[^0-9:]/g, "");
  let h, m;
  if (v.includes(":")) { [h, m] = v.split(":"); }
  else if (v.length <= 2) { h = v; m = "0"; }
  else if (v.length === 3) { h = v.slice(0, 1); m = v.slice(1); }
  else { h = v.slice(0, 2); m = v.slice(2, 4); }
  h = parseInt(h, 10); m = parseInt(m || "0", 10);
  if (isNaN(h) || isNaN(m) || h > 23 || m > 59) return null;
  return `${pad(h)}:${pad(m)}`;
}

let popup = null;
function closePopup() {
  if (!popup) return;
  const done = popup._onClose;
  popup.remove(); popup = null;
  document.removeEventListener("mousedown", outsidePopup, true);
  document.removeEventListener("keydown", escPopup, true);
  if (done) done();
}
function outsidePopup(e) { if (popup && !popup.contains(e.target) && !(popup._owner && popup._owner.contains(e.target))) closePopup(); }
function escPopup(e) { if (e.key === "Escape" && popup) { e.stopPropagation(); e.preventDefault(); closePopup(); } }
function showPopup(el, owner) {
  closePopup();
  popup = el; el._owner = owner;
  document.body.appendChild(el);
  const r = owner.getBoundingClientRect();
  el.style.left = Math.max(8, Math.min(r.left, innerWidth - el.offsetWidth - 8)) + "px";
  if (innerHeight - r.bottom < el.offsetHeight + 12 && r.top > el.offsetHeight + 12) el.style.top = r.top - el.offsetHeight - 6 + "px";
  else el.style.top = r.bottom + 6 + "px";
  document.addEventListener("mousedown", outsidePopup, true);
  document.addEventListener("keydown", escPopup, true);
}

// date picker drawn like the sidebar mini calendar
function openDatePicker(owner, value, onPick, min) {
  let month = parseKey(value || ymd(new Date())); month.setDate(1);
  const box = document.createElement("div");
  box.className = "mini dp-pop";
  const draw = () => {
    const y = month.getFullYear(), m = month.getMonth();
    const gridStart = addDays(month, -month.getDay()), today = ymd(new Date());
    let html = `<div class="mini-head"><button type="button" data-m="-1">‹</button><span class="m-title">${y}년 ${m + 1}월</span><button type="button" data-m="1">›</button></div><div class="mini-grid">`;
    DOWK.forEach((d) => (html += `<div class="dow">${d}</div>`));
    for (let i = 0; i < 42; i++) {
      const d = addDays(gridStart, i), k = ymd(d), cls = ["d"];
      if (d.getMonth() !== m) cls.push("out");
      if (d.getDay() === 0) cls.push("sun");
      if (d.getDay() === 6) cls.push("sat");
      if (k === today) cls.push("dp-today");
      if (k === value) cls.push("jsel");
      if (min && k < min) cls.push("dis");
      html += `<div class="${cls.join(" ")}" data-d="${k}">${d.getDate()}</div>`;
    }
    box.innerHTML = html + '</div><div class="dp-foot"><button type="button" class="link-btn dp-today-btn">오늘</button></div>';
    box.querySelectorAll("[data-m]").forEach((b) => (b.onclick = () => { month.setMonth(month.getMonth() + Number(b.dataset.m)); draw(); }));
    box.querySelectorAll("[data-d]").forEach((c) => (c.onclick = () => { if (c.classList.contains("dis")) return; closePopup(); onPick(c.dataset.d); }));
    box.querySelector(".dp-today-btn").onclick = () => { const k = ymd(new Date()); if (min && k < min) return; closePopup(); onPick(k); };
  };
  draw();
  showPopup(box, owner);
}

// 24h time field with a 30-minute list
function wireTimeField(input, onCommit) {
  const commit = () => {
    const v = normTime(input.value);
    if (v) { if (v !== input.dataset.v) { input.dataset.v = v; input.value = v; onCommit(v); } else input.value = v; }
    else input.value = input.dataset.v || "";
  };
  const openList = () => {
    const menu = document.createElement("div");
    menu.className = "dd-menu time-menu";
    const cur = normTime(input.value) || "09:00";
    for (let i = 0; i < 48; i++) {
      const t = `${pad(Math.floor(i / 2))}:${i % 2 ? "30" : "00"}`;
      const it = document.createElement("button");
      it.type = "button"; it.className = "dd-item" + (t === cur ? " sel" : ""); it.textContent = t;
      it.onmousedown = (e) => e.preventDefault();
      it.onclick = () => { input.value = t; closePopup(); commit(); };
      menu.appendChild(it);
    }
    showPopup(menu, input);
    menu.style.minWidth = input.offsetWidth + "px";
    const [h, mm] = cur.split(":").map(Number);
    const near = menu.children[Math.min(47, h * 2 + (mm >= 30 ? 1 : 0))];
    menu.scrollTop = near.offsetTop - menu.clientHeight / 2 + near.offsetHeight / 2;
  };
  input.addEventListener("focus", () => { input.select(); openList(); });
  input.addEventListener("input", () => closePopup());
  input.addEventListener("blur", () => { commit(); setTimeout(() => { if (popup && popup._owner === input) closePopup(); }, 0); });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); closePopup(); commit(); input.blur(); } });
}

// start/end bookkeeping: moving the start keeps the event's length
function editorStart() { return new Date(`${$("fStartDate").value}T${$("fAllDay").checked ? "00:00" : $("fStartTime").dataset.v || "09:00"}`); }
function editorEnd() { return new Date(`${$("fEndDate").value}T${$("fAllDay").checked ? "00:00" : $("fEndTime").dataset.v || "10:00"}`); }
function setEditorTimes(start, end) {
  $("fStartDate").value = ymd(start); $("fEndDate").value = ymd(end);
  if (!$("fAllDay").checked) {
    $("fStartTime").value = $("fStartTime").dataset.v = hm(start);
    $("fEndTime").value = $("fEndTime").dataset.v = hm(end);
  }
  paintDates();
}
function paintDates() {
  $("fStartDateBtn").textContent = fmtDateKo($("fStartDate").value);
  $("fEndDateBtn").textContent = fmtDateKo($("fEndDate").value);
}
let startRef = null;
function startChanged() {
  const ns = editorStart();
  if (startRef && !isNaN(ns)) {
    const delta = ns - startRef;
    const ne = new Date(editorEnd().getTime() + delta);
    $("fEndDate").value = ymd(ne);
    if (!$("fAllDay").checked) $("fEndTime").value = $("fEndTime").dataset.v = hm(ne);
  }
  startRef = editorStart();
  paintDates();
  const hid = $("fRepeat");
  if (!hid.dataset.custom) buildRepeat(hid.value ? "keep" : "");
  else if (repCustom) {
    // a custom rule follows the new start day (its 일 / n번째 요일 / 요약)
    const key = $("fStartDate").value;
    hid.value = ruleFromCustom(repCustom, key);
    hid.dataset.custom = summaryOf(repCustom, key);
    buildRepeat("custom");
  }
}

/* ---------- repeat ---------- */
// days from `key` to the first day a weekly rule falls on (0 when the start day is one of them)
function firstRuleDay(rule, key) {
  if (!/FREQ=WEEKLY/.test(rule) || !key) return 0;
  const m = rule.match(/BYDAY=([A-Z,]+)(;|$)/);
  if (!m) return 0;
  const days = m[1].split(","), d = parseKey(key).getDay();
  for (let n = 0; n < 7; n++) if (days.includes(DOW_CODES[(d + n) % 7])) return n;
  return 0;
}
let repCustom = null; // { freq, interval, byday:[], monthMode, end, until, count }
function presetRules(k) {
  const d = parseKey(k), code = DOW_CODES[d.getDay()];
  return [
    { value: "", label: "반복 안 함" },
    { value: "RRULE:FREQ=DAILY", label: "매일" },
    { value: `RRULE:FREQ=WEEKLY;BYDAY=${code}`, label: `매주 ${DOWK[d.getDay()]}요일` },
    { value: `RRULE:FREQ=MONTHLY;BYMONTHDAY=${d.getDate()}`, label: `매월 ${d.getDate()}일` },
    { value: "RRULE:FREQ=YEARLY", label: `매년 ${d.getMonth() + 1}월 ${d.getDate()}일` },
    { value: "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", label: "주중 매일 (월–금)" },
  ];
}
function buildRepeat(mode) {
  const holder = $("fRepeatHolder"), hid = $("fRepeat");
  const presets = presetRules($("fStartDate").value);
  if (mode === "keep") {
    // the start date moved: keep the same kind of preset, re-labelled for the new day
    const old = hid.value;
    const i = old.includes("BYDAY=MO,TU") ? 5 : old.includes("DAILY") ? 1 : old.includes("WEEKLY") ? 2 : old.includes("MONTHLY") ? 3 : old.includes("YEARLY") ? 4 : -1;
    hid.value = i > 0 ? presets[i].value : old;
  } else if (mode !== "custom") hid.value = mode || "";
  const opts = presets.slice();
  if (hid.dataset.custom) opts.push({ value: hid.value, label: hid.dataset.custom, short: hid.dataset.custom });
  opts.push({ value: "__custom", label: "맞춤…" });
  holder.innerHTML = "";
  if (!window.Workspace || !Workspace.dropdown) return;
  holder.appendChild(Workspace.dropdown({
    value: hid.value, options: opts, cls: "small rep-pick", title: "반복",
    onChange: (v) => {
      if (v === "__custom") return openCustomRepeat();
      const isCustom = hid.dataset.custom && v === hid.value;
      if (!isCustom) delete hid.dataset.custom;
      hid.value = v; $("repCustom").classList.add("hidden");
      buildRepeat("custom");
    },
  }));
}
function ruleFromCustom(c, startKey) {
  const d = parseKey(startKey);
  const parts = [`FREQ=${c.freq}`];
  if (c.interval > 1) parts.push(`INTERVAL=${c.interval}`);
  if (c.freq === "WEEKLY") parts.push(`BYDAY=${(c.byday.length ? c.byday : [DOW_CODES[d.getDay()]]).join(",")}`);
  if (c.freq === "MONTHLY") {
    if (c.monthMode === "date") parts.push(`BYMONTHDAY=${d.getDate()}`);
    else parts.push(`BYDAY=${c.monthMode === "last" ? -1 : Math.ceil(d.getDate() / 7)}${DOW_CODES[d.getDay()]}`);
  }
  if (c.end === "count") parts.push(`COUNT=${c.count}`);
  if (c.end === "until" && c.until) {
    const u = parseKey(c.until);
    if ($("fAllDay").checked) parts.push(`UNTIL=${c.until.replace(/-/g, "")}`);
    else { u.setHours(23, 59, 59); parts.push(`UNTIL=${u.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "")}`); }
  }
  return "RRULE:" + parts.join(";");
}
function summaryOf(c, startKey) {
  const d = parseKey(startKey);
  const unit = { DAILY: "일", WEEKLY: "주", MONTHLY: "개월", YEARLY: "년" }[c.freq];
  const every = c.interval > 1 ? `${c.interval}${unit}마다` : { DAILY: "매일", WEEKLY: "매주", MONTHLY: "매월", YEARLY: "매년" }[c.freq];
  let s = every;
  if (c.freq === "WEEKLY") s += " " + (c.byday.length ? DOW_CODES.filter((x) => c.byday.includes(x)).map((x) => DOWK[DOW_CODES.indexOf(x)]).join("·") : DOWK[d.getDay()]) + "요일";
  if (c.freq === "MONTHLY") s += c.monthMode === "date" ? ` ${d.getDate()}일` : ` ${c.monthMode === "last" ? "마지막" : NTH[Math.ceil(d.getDate() / 7) - 1]} 주 ${DOWK[d.getDay()]}요일`;
  if (c.freq === "YEARLY") s += ` ${d.getMonth() + 1}월 ${d.getDate()}일`;
  if (c.end === "count") s += `, ${c.count}회`;
  if (c.end === "until" && c.until) s += `, ${fmtDateKo(c.until)}까지`;
  return s;
}
function openCustomRepeat() {
  const k = $("fStartDate").value, d = parseKey(k);
  const c = repCustom || { freq: "WEEKLY", interval: 1, byday: [DOW_CODES[d.getDay()]], monthMode: "date", end: "never", until: ymd(addDays(d, 30)), count: 10 };
  const box = $("repCustom");
  box.classList.remove("hidden");
  const draw = () => {
    const lastWeek = d.getDate() + 7 > new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    box.innerHTML = `<div class="rc-title">맞춤 반복</div>
      <div class="rc-row"><span class="rc-lbl">반복 간격</span><input type="number" class="input rc-int" min="1" max="99" value="${c.interval}"><span class="rc-unit"></span></div>
      ${c.freq === "WEEKLY" ? `<div class="rc-row"><span class="rc-lbl">요일</span><div class="rc-days">${DOW_CODES.map((x, i) => `<button type="button" class="rc-day${c.byday.includes(x) ? " on" : ""}${i === 0 ? " sun" : i === 6 ? " sat" : ""}" data-c="${x}">${DOWK[i]}</button>`).join("")}</div></div>` : ""}
      ${c.freq === "MONTHLY" ? `<div class="rc-row"><span class="rc-lbl">기준</span><div class="rc-seg">
          <button type="button" data-mm="date" class="${c.monthMode === "date" ? "on" : ""}">매월 ${d.getDate()}일</button>
          <button type="button" data-mm="nth" class="${c.monthMode === "nth" ? "on" : ""}">매월 ${NTH[Math.ceil(d.getDate() / 7) - 1]} ${DOWK[d.getDay()]}요일</button>
          ${lastWeek ? `<button type="button" data-mm="last" class="${c.monthMode === "last" ? "on" : ""}">매월 마지막 ${DOWK[d.getDay()]}요일</button>` : ""}</div></div>` : ""}
      <div class="rc-row rc-endrow"><span class="rc-lbl">종료</span><div class="rc-seg">
          <button type="button" data-end="never" class="${c.end === "never" ? "on" : ""}">없음</button>
          <button type="button" data-end="until" class="${c.end === "until" ? "on" : ""}">날짜</button>
          <button type="button" data-end="count" class="${c.end === "count" ? "on" : ""}">횟수</button></div>
        ${c.end === "until" ? `<button type="button" class="input date-btn rc-until">${fmtDateKo(c.until)}</button>` : ""}
        ${c.end === "count" ? `<input type="number" class="input rc-count" min="1" max="999" value="${c.count}"><span>회</span>` : ""}</div>
      <div class="rc-sum">${summaryOf(c, k)}</div>
      <div class="rc-actions"><button type="button" class="btn-ghost small rc-cancel">취소</button><button type="button" class="btn-primary small rc-ok">적용</button></div>`;
    box.querySelector(".rc-unit").appendChild(Workspace.dropdown({
      value: c.freq, cls: "small", title: "단위",
      options: [["DAILY", "일"], ["WEEKLY", "주"], ["MONTHLY", "개월"], ["YEARLY", "년"]].map(([v, l]) => ({ value: v, label: l })),
      onChange: (v) => { c.freq = v; draw(); },
    }));
    const int = box.querySelector(".rc-int");
    int.oninput = () => { c.interval = Math.max(1, Math.min(99, parseInt(int.value, 10) || 1)); box.querySelector(".rc-sum").textContent = summaryOf(c, k); };
    box.querySelectorAll(".rc-day").forEach((b) => (b.onclick = () => {
      const x = b.dataset.c;
      c.byday = c.byday.includes(x) ? c.byday.filter((y) => y !== x) : [...c.byday, x];
      if (!c.byday.length) c.byday = [x];
      draw();
    }));
    box.querySelectorAll("[data-mm]").forEach((b) => (b.onclick = () => { c.monthMode = b.dataset.mm; draw(); }));
    box.querySelectorAll("[data-end]").forEach((b) => (b.onclick = () => { c.end = b.dataset.end; draw(); }));
    const until = box.querySelector(".rc-until");
    if (until) until.onclick = () => openDatePicker(until, c.until, (v) => { c.until = v; draw(); }, k);
    const cnt = box.querySelector(".rc-count");
    if (cnt) cnt.oninput = () => { c.count = Math.max(1, Math.min(999, parseInt(cnt.value, 10) || 1)); box.querySelector(".rc-sum").textContent = summaryOf(c, k); };
    box.querySelector(".rc-cancel").onclick = () => { box.classList.add("hidden"); buildRepeat("custom"); };
    box.querySelector(".rc-ok").onclick = () => box._apply();
  };
  box._apply = () => {
    repCustom = c;
    const hid = $("fRepeat"), key = $("fStartDate").value;
    hid.value = ruleFromCustom(c, key);
    hid.dataset.custom = summaryOf(c, key);
    box.classList.add("hidden");
    buildRepeat("custom");
  };
  // Enter inside 맞춤 반복 = 적용 (not saving the whole event)
  box.onkeydown = (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault(); e.stopPropagation();
    const n = box.querySelector(".rc-int"); if (n) n.dispatchEvent(new Event("input"));
    const cn = box.querySelector(".rc-count"); if (cn) cn.dispatchEvent(new Event("input"));
    box._apply();
  };
  draw();
}
// an existing rule back into the picker: a preset, or 맞춤 with its summary
function setRepeatValue(rule) {
  const hid = $("fRepeat"), key = $("fStartDate").value;
  hid.value = rule;
  if (!presetRules(key).some((o) => o.value === rule)) {
    const P = Object.fromEntries(rule.replace(/^RRULE:/, "").split(";").map((x) => x.split("=")));
    const c = { freq: P.FREQ || "DAILY", interval: Math.max(1, +P.INTERVAL || 1), byday: [], monthMode: "date", end: "never", until: key, count: 10 };
    if (c.freq === "WEEKLY") c.byday = (P.BYDAY || "").split(",").filter(Boolean);
    if (c.freq === "MONTHLY" && P.BYDAY) c.monthMode = P.BYDAY.startsWith("-1") ? "last" : "nth";
    if (P.COUNT) { c.end = "count"; c.count = +P.COUNT; }
    if (P.UNTIL) { c.end = "until"; c.until = `${P.UNTIL.slice(0, 4)}-${P.UNTIL.slice(4, 6)}-${P.UNTIL.slice(6, 8)}`; }
    repCustom = c;
    hid.dataset.custom = summaryOf(c, key);
  }
  buildRepeat("custom");
}
function resetEditorExtras(isNew) {
  repCustom = null;
  delete $("fRepeat").dataset.custom;
  $("repCustom").classList.add("hidden");
  $("fRepeatHolder").classList.toggle("hidden", !isNew);
  ["fStartTime", "fEndTime"].forEach((id) => ($(id).dataset.v = $(id).value));
  startRef = editorStart();
  paintDates();
  buildRepeat("");
}
document.addEventListener("DOMContentLoaded", () => {
  wireTimeField($("fStartTime"), startChanged);
  wireTimeField($("fEndTime"), () => {});
  $("fStartDateBtn").onclick = () => openDatePicker($("fStartDateBtn"), $("fStartDate").value, (v) => { $("fStartDate").value = v; startChanged(); });
  $("fEndDateBtn").onclick = () => openDatePicker($("fEndDateBtn"), $("fEndDate").value, (v) => { $("fEndDate").value = v; paintDates(); }, $("fStartDate").value);
});

/* ---------- sidebar flip clock (12h + AM/PM) ---------- */
function buildFlipClock() {
  const box = $("flipClock");
  if (!box) return;
  box.innerHTML = [0, 1, 2].map(() => '<span class="fc-card"><span class="fc-top"><b></b></span><span class="fc-bot"><b></b></span><span class="fc-flip-top"><b></b></span><span class="fc-flip-bot"><b></b></span></span>').join("");
  const cards = [...box.querySelectorAll(".fc-card")];
  // 12-hour clock: AM / PM badge sits in the top-left corner of the hour card
  const ampm = document.createElement("span");
  ampm.className = "fc-ampm";
  cards[0].appendChild(ampm);
  const set =(card, v, animate) => {
    if (card.dataset.v === v) return;
    const old = card.dataset.v || v;
    card.dataset.v = v;
    const [top, bot, ft, fb] = card.querySelectorAll("b");
    if (!animate) { top.textContent = bot.textContent = ft.textContent = fb.textContent = v; return; }
    // static halves: new top, old bottom; flaps: old top falls, new bottom lands
    top.textContent = v; bot.textContent = old; ft.textContent = old; fb.textContent = v;
    card.classList.remove("flip"); void card.offsetWidth; card.classList.add("flip");
    clearTimeout(card._t);
    card._t = setTimeout(() => { bot.textContent = v; card.classList.remove("flip"); }, 600);
  };
  let first = true;
  const tick = () => {
    const n = new Date();
    const h = n.getHours();
    ampm.textContent = h < 12 ? "AM" : "PM";
    [pad(h % 12 || 12), pad(n.getMinutes()), pad(n.getSeconds())].forEach((v, i) => set(cards[i], v, !first));
    first = false;
    setTimeout(tick, 1000 - (Date.now() % 1000) + 5);
  };
  tick();
  box.onclick = () => { if (window.Workspace && Workspace.tab !== "calendar") Workspace.showTab("calendar"); if (calendar) goToday(); };
}
document.addEventListener("DOMContentLoaded", buildFlipClock);

/* ================= phone layout (≤ 760px): one-line top bar · ⋯ sheet · ＋ button · bottom sheets · swipe rows ================= */
(() => {
  const $p = (id) => document.getElementById(id);
  const curTab = () => (window.Workspace && Workspace.tab) || "calendar";
  const shown = (el) => !!(el && el.offsetParent);
  // move an element somewhere else and back (a comment marks its home)
  function park(el, into) {
    if (!el || el._home) return;
    el._home = document.createComment("home");
    el.parentNode.insertBefore(el._home, el);
    into.appendChild(el);
  }
  function unpark(el) {
    if (!el || !el._home) return;
    if (el._home.isConnected) el._home.parentNode.insertBefore(el, el._home);
    else el.remove();
    el._home.remove(); el._home = null;
  }

  let ui = null;
  function build() {
    if (ui) return ui;
    const top = document.querySelector(".topbar");
    const bar = document.createElement("div");
    bar.className = "ph-bar";
    top.insertBefore(bar, $p("tabs"));
    const moreBtn = document.createElement("button");
    moreBtn.type = "button"; moreBtn.className = "icon-btn ph-more-btn"; moreBtn.textContent = "⚙"; moreBtn.title = "설정";
    top.appendChild(moreBtn);
    const dim = document.createElement("div");
    dim.className = "ph-dim hidden";
    const more = document.createElement("div");
    more.className = "ph-sheet ph-more hidden";
    more.innerHTML = '<div class="ph-handle"></div><div class="ph-more-body"></div>';
    const add = document.createElement("div");
    add.className = "ph-sheet ph-add hidden";
    add.innerHTML = '<div class="ph-handle"></div><div class="ph-add-head"><b class="ph-add-t"></b><div class="segmented ph-kind"></div><button type="button" class="link-btn ph-close">취소</button></div><div class="ph-add-body"></div>';
    const fab = document.createElement("button");
    fab.type = "button"; fab.className = "ph-fab hidden"; fab.innerHTML = '<span class="fx">＋</span>'; fab.title = "추가";
    // ＋ opens a menu of what to add (the button morphs into ×)
    const dialDim = document.createElement("div"); dialDim.className = "ph-dial-dim";
    const dial = document.createElement("div"); dial.className = "ph-dial";
    // 표시 ▾ (calendar): which layers show, as switch pills that drop down from the button
    const show = document.createElement("div");
    show.className = "ph-showdd";
    document.body.append(dim, more, add, show, dialDim, dial, fab);
    const sections = {};
    [["calendar", "캘린더"], ["projects", "할 일 · 프로젝트"], ["journal", "다이어리"], ["all", "화면"]].forEach(([k, l]) => {
      const s = document.createElement("section");
      s.className = "ph-sec"; s.dataset.tab = k;
      s.innerHTML = `<div class="ph-sec-t">${l}</div><div class="ph-sec-b"></div>`;
      more.querySelector(".ph-more-body").appendChild(s);
      sections[k] = s.querySelector(".ph-sec-b");
    });
    // ⚙: this tab's settings, straight away
    moreBtn.onclick = () => {
      closeAll();
      const t = curTab();
      const b = $p(t === "calendar" ? "calSettingsBtn" : t === "journal" ? "jSettingsBtn" : "settingsBtn") || $p("settingsBtn") || $p("calSettingsBtn");
      if (b) b.click();
    };
    dim.onclick = () => closeAll();
    add.querySelector(".ph-close").onclick = () => closeAll();
    fab.onclick = () => (document.body.classList.contains("ph-dial-on") ? dialClose() : dialOpen());
    dialDim.onclick = () => { dialClose(); document.body.classList.remove("ph-show-on"); };
    // a form sent from the sheet closes it (the list below is drawn again)
    add.addEventListener("submit", () => setTimeout(() => { if (!add.classList.contains("hidden")) closeAll(); }, 60));
    ui = { top, bar, moreBtn, dim, more, add, show, fab, sections, dial };
    return ui;
  }

  const PARK = {
    calendar: ["todayBtn", ".cal-menu-wrap", "calSettingsBtn"],
    projects: ["settingsBtn"],
    journal: ["jMonthBtn", "jSettingsBtn"],
    all: ["themeBtn", "refreshBtn"],
  };
  const pick = (k) => (k.startsWith(".") ? document.querySelector(k) : $p(k));
  let on = false;
  const TAB_SHORT = { projects: "할 일", memo: "메모" };
  function enter() {
    if (on) return; on = true;
    build();
    Object.entries(PARK).forEach(([t, ids]) => ids.forEach((k) => park(pick(k), ui.sections[t])));
    document.querySelectorAll("#tabs button").forEach((b) => {
      const tn = [...b.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
      if (tn && TAB_SHORT[b.dataset.tab]) { b._full = tn.textContent; tn.textContent = TAB_SHORT[b.dataset.tab]; }
    });
    document.body.classList.add("ph");
    const mb = $p("calMemoBtn"), lg = $p("calLayers");
    if (mb && lg && mb.parentNode !== lg) lg.appendChild(mb);
    const vs = $p("viewSwitch");
    if (vs && !$p("phShow")) {
      const c = document.createElement("button");
      c.type = "button"; c.id = "phShow"; c.className = "ph-show-btn"; c.textContent = "표시 ▾";
      c.onclick = () => (document.body.classList.contains("ph-show-on") ? closeAll() : openShow());
      vs.after(c);
    }
    refresh();
  }
  function leave() {
    if (!on) return; on = false;
    closeAll();
    Object.values(PARK).flat().forEach((k) => unpark(pick(k)));
    document.querySelectorAll("#tabs button").forEach((b) => {
      const tn = [...b.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
      if (tn && b._full) tn.textContent = b._full;
    });
    document.body.classList.remove("ph");
    const mb = $p("calMemoBtn"), lg = $p("calLayers");
    if (mb && lg && mb.parentNode === lg) lg.after(mb);
    $p("phShow")?.remove();
    setMemoOnly(false);
    document.querySelectorAll(".ph-addrow").forEach((r) => r.remove());
    ui.fab.classList.add("hidden");
  }

  /* ---- 표시 ▾: 일정 · 할 일 · 기록 · 메모 on/off as pills dropping down from the button ---- */
  const SHOW_ICO = { ev: "📅", todo: "✅", log: "📝" };
  function openShow() {
    closeAll();
    const body = ui.show;
    body.innerHTML = "";
    const btn = $p("phShow");
    if (btn) {
      const r = btn.getBoundingClientRect();
      body.style.top = r.bottom + 10 + "px"; body.style.right = Math.max(8, innerWidth - r.right) + "px";
      // the button itself stays sharp above the blur (a copy in its place; tap = close)
      const x = document.createElement("button");
      x.type = "button"; x.className = "ph-show-btn ph-show-x"; x.textContent = "표시 ▴";
      Object.assign(x.style, { top: r.top + "px", left: r.left + "px", width: r.width + "px", height: r.height + "px" });
      x.onclick = () => closeAll();
      body.appendChild(x);
    }
    const onList = calendar && calendar.view.type === "phoneList";
    document.querySelectorAll("#calLayers button").forEach((b) => {
      const memo = b.id === "calMemoBtn";
      if (memo && !onList) return; // phone: no 메모 모아보기 panel under the calendar (the 메모 tab has it)
      const row = document.createElement("button");
      row.type = "button"; row.className = "ph-show-row";
      row.style.setProperty("--i", String(body.querySelectorAll(".ph-show-row").length));
      const label = memo ? (onList ? "메모 있는 것만" : "메모 모아보기") : b.textContent.trim();
      row.innerHTML = `<span class="ps-ico">${memo ? "📄" : SHOW_ICO[b.dataset.layer] || ""}</span><span class="ps-l"></span>${memo && !onList ? '<span class="ps-go">›</span>' : '<span class="ps-sw"></span>'}`;
      row.querySelector(".ps-l").textContent = label;
      const paint = () => row.classList.toggle("on", memo ? !!memoOnly : b.classList.contains("on"));
      paint();
      row.onclick = () => {
        if (memo && !onList) { closeAll(); b.click(); return; }
        b.click(); paint();
      };
      body.appendChild(row);
    });
    void body.offsetWidth;
    document.body.classList.add("ph-show-on");
  }

  /* ---- the one-line top bar ---- */
  const navBtn = (txt, fn, cls = "") => { const b = document.createElement("button"); b.type = "button"; b.className = "ph-nav " + cls; b.textContent = txt; b.onclick = fn; return b; };
  function pill(txt, fn) { const b = document.createElement("button"); b.type = "button"; b.className = "ph-pill"; b.textContent = txt; b.onclick = fn; return b; }
  function viewMenu(anchor) {
    const items = [...document.querySelectorAll("#viewSwitch button")].filter((b) => !b.classList.contains("hidden") && getComputedStyle(b).display !== "none");
    popMenu(anchor, items.map((b) => ({ label: b.textContent.trim(), on: b.classList.contains("active"), fn: () => b.click() })));
  }
  function popMenu(anchor, items) {
    document.querySelectorAll(".ph-pop").forEach((m) => m.remove());
    const m = document.createElement("div");
    m.className = "ph-pop";
    items.forEach((it) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = it.label; b.className = it.on ? "on" : "";
      b.onclick = () => { m.remove(); it.fn(); };
      m.appendChild(b);
    });
    document.body.appendChild(m);
    const r = anchor.getBoundingClientRect();
    m.style.top = r.bottom + 6 + "px";
    m.style.right = Math.max(8, innerWidth - r.right) + "px";
    setTimeout(() => document.addEventListener("pointerdown", function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener("pointerdown", off, true); } }, true));
  }
  function drawBar() {
    const bar = ui.bar, t = curTab();
    bar.innerHTML = "";
    const mid = document.createElement("div");
    mid.className = "ph-mid";
    if (t === "calendar" || t === "journal") mid.classList.add("ctr"); // a date: centered on the screen
    if (t === "calendar") {
      const ttl = Object.assign(document.createElement("b"), { className: "ph-title tap", textContent: $p("title").textContent, title: "오늘로" });
      ttl.onclick = () => $p("todayBtn").click();
      mid.append(navBtn("‹", () => $p("prevBtn").click()), ttl, navBtn("›", () => $p("nextBtn").click()));
      bar.appendChild(mid);
    } else if (t === "journal") {
      // like the calendar: tap the date = 오늘 (no separate 오늘 button, so nothing overlaps the title)
      const ttl = Object.assign(document.createElement("b"), { className: "ph-title tap", textContent: $p("jTitle").textContent, title: "오늘로" });
      ttl.onclick = () => $p("jToday") && $p("jToday").click();
      mid.append(navBtn("‹", () => $p("jPrev").click()), ttl, navBtn("›", () => $p("jNext").click()));
      if ($p("jToday")) { const tb = pill("오늘", () => $p("jToday").click()); tb.classList.add("ph-today"); bar.appendChild(tb); } // next to the ☰ menu
      bar.appendChild(mid);
      if ($p("jMonthBtn") && document.querySelector("#jMode .active[data-m=diary]")) bar.appendChild(pill("📅", () => $p("jMonthBtn").click()));
    } else if (t === "projects") {
      const name = document.querySelector("#projMain .pd-name");
      if (name && shown(document.querySelector("#projMain .pd-head"))) {
        mid.classList.add("left");
        const dot = document.querySelector("#projMain .pd-color");
        mid.append(navBtn("‹", () => Workspace.back(), "back"));
        const ttl = Object.assign(document.createElement("b"), { className: "ph-title", textContent: name.value });
        if (dot) ttl.style.setProperty("--c", getComputedStyle(dot).backgroundColor);
        ttl.classList.add("dot");
        mid.appendChild(ttl);
      } else {
        mid.classList.add("left");
        const act = document.querySelector("#pjMode button.active");
        mid.appendChild(Object.assign(document.createElement("b"), { className: "ph-title", textContent: act ? act.textContent.replace(/^\S+\s/, "") : "할 일" }));
      }
      bar.appendChild(mid);
    } else {
      mid.classList.add("left");
      mid.appendChild(Object.assign(document.createElement("b"), { className: "ph-title", textContent: "메모 모아보기" }));
      bar.appendChild(mid);
    }
    // ⋯ shows only this tab's section (and the common one)
    ui.more.querySelectorAll(".ph-sec").forEach((s) => s.classList.toggle("hidden", !(s.dataset.tab === t || s.dataset.tab === "all") || !s.querySelector(".ph-sec-b").children.length));
  }

  /* ---- ＋ ---- */
  function fabTarget() {
    const t = curTab();
    if (t === "calendar") return { fn: () => $p("newEventBtn").click() };
    if (t === "journal") {
      const rf = document.querySelector("#jRoutine form.rt-add");
      if (shown($p("jRoutine")) && rf) return { forms: [["루틴", rf]], title: "새 루틴" };
      const f = document.querySelector("#jSpend .js-add");
      return shown($p("jLedger")) && f ? { forms: [["지출 · 수입", f]], title: "가계부" } : null;
    }
    if (t === "projects") {
      if (shown(document.querySelector("#projMain .pd-head"))) {
        const f = document.querySelector("#projMain .pd-todo .todo-add"), l = document.querySelector("#projMain .log-card .log-add");
        return f ? { forms: [["할 일", f], ...(l ? [["기록", l]] : [])], title: "새로 추가" } : null;
      }
      const mode = document.querySelector("#pjMode button.active");
      const v = mode && mode.dataset.v;
      if (v === "proj") return shown($p("newProjectBtn")) || $p("newProjectBtn") ? { fn: () => $p("newProjectBtn").click() } : null;
      if (v === "items") {
        const f = document.querySelector("#projTop .it-card .todo-add:not(.log-add)"), l = document.querySelector("#projTop .log-add");
        return f ? { forms: [["할 일", f], ...(l ? [["기록", l]] : [])], title: "새로 추가" } : null;
      }
    }
    return null;
  }
  /* ---- ＋ menu: 일정 · 할 일 · 기록 · 지출·수입 · 프로젝트 ---- */
  const later = (ms) => new Promise((r) => setTimeout(r, ms));
  function openKind(k) {
    $p("newEventBtn").click();
    setTimeout(() => { const b = document.querySelector(`#fKind [data-k="${k}"]`); if (b) b.click(); }, 40);
  }
  function inProject() { return curTab() === "projects" && shown(document.querySelector("#projMain .pd-head")); }
  function projectForm(i) {
    const x = fabTarget();
    if (!x || !x.forms || !x.forms[i]) return false;
    openAdd(x.title, x.forms);
    const k = ui.add.querySelectorAll(".ph-kind button")[i]; if (k) k.click();
    return true;
  }
  async function moneyAdd() {
    if (curTab() !== "journal") { const t = [...document.querySelectorAll("#tabs button")].find((b) => b.textContent.includes("다이어리")); if (t) t.click(); else Workspace.showTab("journal"); await later(250); }
    const m = document.querySelector('#jMode [data-m="money"]');
    if (m && !m.classList.contains("active")) { m.click(); await later(300); }
    fabAction();
  }
  async function projectAdd() {
    if (curTab() !== "projects") { const t = [...document.querySelectorAll("#tabs button")].find((b) => b.textContent.includes("할 일")); if (t) t.click(); else Workspace.showTab("projects"); await later(250); }
    const v = document.querySelector('#pjMode [data-v="proj"]');
    if (v && !v.classList.contains("active")) { v.click(); await later(250); }
    const b = $p("newProjectBtn"); if (b) b.click();
    // bring the new project into view
    await later(250);
    const a = document.activeElement, c = (a && a.closest && a.closest(".pj-card")) || [...document.querySelectorAll("#page-projects .pj-card")].pop();
    if (c) c.scrollIntoView({ block: "center", behavior: "smooth" });
  }
  // what ＋ offers on each tab (tabs not listed get no ＋)
  const DIAL_ITEMS = {
    log: ["📝", "기록", () => { if (!(curTab() === "projects" && projectForm(1))) openKind("log"); }],
    todo: ["✅", "할 일", () => { if (!(curTab() === "projects" && projectForm(0))) openKind("todo"); }],
    event: ["📅", "일정", () => openKind("event")],
  };
  const DIAL_TABS = { calendar: ["log", "todo", "event"], projects: ["log", "todo"] };
  const dialFor = () => (DIAL_TABS[curTab()] || []).map((k) => DIAL_ITEMS[k]);
  function dialOpen() {
    closeAll();
    const d = ui.dial;
    d.innerHTML = "";
    const DIAL = dialFor();
    if (!DIAL.length) return;
    DIAL.forEach(([ic, label, fn], i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.style.setProperty("--i", String(DIAL.length - 1 - i));
      b.style.setProperty("--dy", (DIAL.length - i) * 62 + "px");
      b.innerHTML = `<i>${ic}</i><span>${label}</span>`;
      b.onclick = () => { dialClose(); fn(); };
      d.appendChild(b);
    });
    void d.offsetWidth;
    document.body.classList.add("ph-dial-on");
  }
  function dialClose() { document.body.classList.remove("ph-dial-on"); }
  window.phoneDialClose = dialClose;
  function fabAction() {
    const x = fabTarget();
    if (!x) return;
    if (x.fn) return x.fn();
    openAdd(x.title, x.forms);
  }
  let addForms = [];
  function openAdd(title, forms) {
    closeAll();
    addForms = forms.map(([, f]) => f);
    const body = ui.add.querySelector(".ph-add-body"), seg = ui.add.querySelector(".ph-kind");
    ui.add.querySelector(".ph-add-t").textContent = title;
    seg.innerHTML = "";
    seg.classList.toggle("hidden", forms.length < 2);
    const show = (i) => {
      forms.forEach(([, f], j) => f.classList.toggle("ph-off", j !== i));
      seg.querySelectorAll("button").forEach((b, j) => b.classList.toggle("active", j === i));
      const inp = forms[i][1].querySelector("input.js-amt-in, input.ta-input, input.js-input, input");
      if (inp) setTimeout(() => inp.focus(), 60);
    };
    forms.forEach(([l], i) => { const b = document.createElement("button"); b.type = "button"; b.textContent = l; b.onclick = () => show(i); seg.appendChild(b); });
    forms.forEach(([, f]) => park(f, body));
    ui.dim.classList.remove("hidden"); ui.add.classList.remove("hidden");
    show(0);
  }
  function openMore() {
    closeAll();
    drawBar();
    ui.dim.classList.remove("hidden"); ui.more.classList.remove("hidden");
  }
  function closeAll() {
    if (!ui) return;
    addForms.forEach((f) => { f.classList.remove("ph-off"); unpark(f); });
    addForms = [];
    if (document.activeElement && ui.add.contains(document.activeElement)) document.activeElement.blur();
    ui.dim.classList.add("hidden"); ui.more.classList.add("hidden"); ui.add.classList.add("hidden"); document.body.classList.remove("ph-show-on");
    document.querySelectorAll(".ph-pop").forEach((m) => m.remove());
  }
  // the ledger form is drawn again when 지출 ⇄ 수입 flips: put the new one in the open sheet
  window.phoneRefreshAdd = () => {
    if (!ui || ui.add.classList.contains("hidden") || !addForms.some((f) => f.classList.contains("js-add"))) return;
    ui.add.classList.add("no-anim"); ui.dim.classList.add("no-anim");
    closeAll(); fabAction();
    setTimeout(() => { ui.add.classList.remove("no-anim"); ui.dim.classList.remove("no-anim"); }, 400);
  };
  window.phoneSheetOpen = () => !!(ui && (!ui.add.classList.contains("hidden") || !ui.more.classList.contains("hidden")));
  window.phoneCloseSheets = closeAll;

  /* ---- swipe the calendar left / right = ‹ › (the new range slides in from that side) ---- */
  function setupCalSwipe() {
    const root = $p("calendar");
    if (!root) return;
    // the page follows the finger; let go past 30% of the width (or flick) = next / previous, else it springs back
    let s = null;
    const busy = () => document.querySelector(".fc-event-dragging, .fc-event-resizing, .fc-event-mirror");
    const harness = () => root.querySelector(".fc-view-harness");
    const calm = () => document.documentElement.classList.contains("calm");
    root.addEventListener("touchstart", (e) => {
      s = on && e.touches.length === 1 && !busy() ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now(), drag: false, dx: 0 } : null;
    }, { passive: true });
    root.addEventListener("touchmove", (e) => {
      if (!s) return;
      const dx = e.touches[0].clientX - s.x, dy = e.touches[0].clientY - s.y;
      if (!s.drag) {
        if (busy()) { s = null; return; }
        if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4) s.drag = true;
        else if (Math.abs(dy) > 12) { s = null; return; }
        else return;
      }
      e.preventDefault();
      s.dx = dx;
      const h = harness();
      if (h) { h.style.transition = "none"; h.style.transform = `translateX(${dx}px)`; h.style.opacity = String(1 - Math.min(0.5, Math.abs(dx) / root.clientWidth)); }
    }, { passive: false });
    const end = () => {
      if (!s || !calendar) { s = null; return; }
      const { drag, dx, t } = s;
      s = null;
      const h = harness();
      if (!drag || !h) return;
      const w = root.clientWidth, go = Math.abs(dx) > w * 0.3 || (Date.now() - t < 300 && Math.abs(dx) > 50);
      const ease = "transform .18s cubic-bezier(.2,.8,.2,1), opacity .18s";
      if (!go) { h.style.transition = calm() ? "none" : ease; h.style.transform = ""; h.style.opacity = ""; return; }
      const next = dx < 0;
      const swap = () => {
        next ? calendar.next() : calendar.prev();
        const nh = harness();
        if (!nh) return;
        nh.style.transition = "none"; nh.style.transform = `translateX(${next ? w * 0.4 : -w * 0.4}px)`; nh.style.opacity = "0.4";
        void nh.offsetWidth;
        nh.style.transition = calm() ? "none" : ease; nh.style.transform = ""; nh.style.opacity = "";
      };
      if (calm()) { h.style.transform = ""; h.style.opacity = ""; swap(); return; }
      h.style.transition = ease; h.style.transform = `translateX(${next ? -w : w}px)`; h.style.opacity = "0";
      setTimeout(swap, 170);
    };
    root.addEventListener("touchend", end, { passive: true });
    root.addEventListener("touchcancel", end, { passive: true });
  }

  /* ---- swipe a to-do / record row: → 완료, ← [기록으로 · 메모 · 삭제]; long press = the same menu ---- */
  function closeActs(except) {
    document.querySelectorAll("li.todo.sw-open").forEach((li) => { if (li !== except) { li.classList.remove("sw-open"); li.style.transform = ""; } });
  }
  function openActs(li) {
    closeActs(li);
    let a = li.querySelector(":scope > .sw-acts");
    if (!a) {
      a = document.createElement("div");
      a.className = "sw-acts";
      const isLog = li.classList.contains("log-row");
      const mk = (cls, ico, l, sel) => {
        const b = document.createElement("button");
        b.type = "button"; b.className = cls; b.innerHTML = `<i>${ico}</i>${l}`;
        b.onclick = (e) => { e.stopPropagation(); const src = li.querySelector(sel); li.classList.remove("sw-open"); li.style.transform = ""; if (src) src.click(); };
        return b;
      };
      a.append(mk("sw-swap", "⇄", isLog ? "할 일로" : "기록으로", ".tswap"), mk("sw-memo", "📝", "메모", ".tmemo"), mk("sw-del", "✕", "삭제", ".tdel"));
      // 묶음에서 빼기 / 묶음에 넣기 live here on the phone instead of on the row
      if (li.querySelector(".tb-out")) a.prepend(mk("sw-bun", "↥", "묶음 빼기", ".tb-out"));
      else if (li.querySelector(".tb-pick")) a.prepend(mk("sw-bun", "▤", "묶음", "button.tb-pick, .tb-pick > button"));
      li.style.setProperty("--sw", a.children.length * 58 + "px");
      li.appendChild(a);
    }
    li.style.transform = "";
    li.classList.add("sw-open");
  }
  function setupSwipe() {
    const root = $p("page-projects");
    let s = null;
    root.addEventListener("touchstart", (e) => {
      if (!on || e.touches.length !== 1) return;
      const li = e.target.closest("li.todo");
      if (!li || e.target.closest(".sw-acts, .dd, .dd-menu")) return;
      if (!li.classList.contains("sw-open")) closeActs();
      const x = e.touches[0].clientX, y = e.touches[0].clientY;
      s = { li, x, y, dx: 0, drag: false, lp: setTimeout(() => { if (s && !s.drag) { openActs(li); li._swiped = Date.now(); s = null; } }, 550) };
    }, { passive: true });
    root.addEventListener("touchmove", (e) => {
      if (!s) return;
      const dx = e.touches[0].clientX - s.x, dy = e.touches[0].clientY - s.y;
      if (!s.drag) {
        if (Math.abs(dx) > 8 || Math.abs(dy) > 8) clearTimeout(s.lp);
        if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.4) s.drag = true;
        else if (Math.abs(dy) > 12) { s = null; return; }
        else return;
      }
      e.preventDefault();
      s.dx = dx;
      const base = s.li.classList.contains("sw-open") ? -(parseFloat(s.li.style.getPropertyValue("--sw")) || 174) : 0;
      s.li.classList.add("sw-drag");
      s.li.style.transform = `translateX(${Math.max(-250, Math.min(120, base + dx))}px)`;
    }, { passive: false });
    const end = () => {
      if (!s) return;
      clearTimeout(s.lp);
      const { li, dx, drag } = s;
      s = null;
      if (!drag) return;
      li._swiped = Date.now();
      li.classList.remove("sw-drag");
      li.style.transform = "";
      const wasOpen = li.classList.contains("sw-open");
      if (wasOpen) { if (dx > 40) li.classList.remove("sw-open"); return; }
      if (dx > 80 && !li.classList.contains("log-row")) { const c = li.querySelector(".tcheck"); li._swiped = 0; if (c) c.click(); li._swiped = Date.now(); }
      else if (dx < -60) openActs(li);
    };
    root.addEventListener("touchend", end, { passive: true });
    root.addEventListener("touchcancel", end, { passive: true });
    // the tap that ends a swipe doesn't also open / edit the row
    root.addEventListener("click", (e) => {
      const li = e.target.closest("li.todo");
      if (li && li._swiped && Date.now() - li._swiped < 400) { e.preventDefault(); e.stopPropagation(); return; }
      if (!e.target.closest(".sw-acts")) closeActs();
    }, true);
  }

  /* ---- keep it all current ---- */
  let raf = 0;
  function refresh() {
    if (!on) return;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      drawBar();
      ui.fab.classList.toggle("hidden", !dialFor().length || window.phoneSheetOpen() || !!document.querySelector("#modalOverlay:not(.hidden)"));
      drawAddRows();
    });
  }
  /* ---- 「＋ 추가」 row where the PC entry line sits (hidden on the phone): opens the input sheet ---- */
  const ADD_ROWS = [
    ["#page-projects .it-card > .todo-add:not(.log-add)", "할 일 추가", 0],
    ["#page-projects .pd-todo > .todo-add", "할 일 추가", 0],
    ["#page-projects .log-card > form.log-add", "기록 추가", 1],
    ["#jSpend .js-add", "지출 · 수입 추가", 0],
    ["#jRoutine form.rt-add", "루틴 추가", 0],
  ];
  function drawAddRows() {
    ADD_ROWS.forEach(([sel, label, kind]) => document.querySelectorAll(sel).forEach((f) => {
      if (!f.parentElement || f.closest(".ph-sheet")) return;
      const prev = f.previousElementSibling;
      if (prev && prev.classList.contains("ph-addrow")) return;
      const b = document.createElement("button");
      b.type = "button"; b.className = "ph-addrow";
      b.innerHTML = `<b>＋</b>${label}`;
      b.onclick = () => { fabAction(); if (kind) { const k = ui.add.querySelectorAll(".ph-kind button")[kind]; if (k) k.click(); } };
      f.parentElement.insertBefore(b, f);
    }));
  }
  // the pages redraw their lists (and entry lines) often: put the rows back right away
  new MutationObserver(() => { if (on) drawAddRows(); }).observe(document.body, { subtree: true, childList: true });
  function init() {
    if (!window.Workspace || !$p("prevBtn")) return setTimeout(init, 200);
    const mq = matchMedia("(max-width: 760px)");
    const apply = () => (mq.matches ? enter() : leave());
    mq.addEventListener("change", apply);
    apply();
    setupSwipe();
    setupCalSwipe();
    const mo = new MutationObserver(() => refresh());
    const watch = (el, opts) => el && mo.observe(el, opts);
    document.querySelectorAll(".page").forEach((p) => watch(p, { attributes: true, attributeFilter: ["class"] }));
    ["pjMode", "jMode", "viewSwitch"].forEach((id) => watch($p(id), { attributes: true, subtree: true, attributeFilter: ["class"] }));
    ["title", "jTitle", "projMain", "projTop", "jLedger", "jDiary"].forEach((id) => watch($p(id), { childList: true, characterData: true, subtree: id === "title" || id === "jTitle", attributes: id === "jLedger" || id === "jDiary", attributeFilter: id === "jLedger" || id === "jDiary" ? ["class"] : undefined }));
    watch($p("calendar"), { childList: true, subtree: true });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();

/* Sliding highlight: every segmented control and tab bar moves its highlight across like a toggle,
   also when the group is drawn again (it starts where that group's highlight last was) */
(function () {
  const last = new Map();
  const btns = (g) => [...g.children].filter((c) => c.tagName === "BUTTON");
  const keyOf = (g) => g.id || g.className.replace(/\bsl(-still)?\b/g, "").trim() + ":" + btns(g).map((b) => b.textContent.trim()).join("|");
  const same = (a, b) => a && b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
  function place(g, animate) {
    let th = g.querySelector(":scope > .slide-thumb");
    if (!th) { th = document.createElement("i"); th.className = "slide-thumb"; th.setAttribute("aria-hidden", "true"); g.prepend(th); g.classList.add("sl"); }
    if (!g.offsetWidth) return;
    const act = btns(g).find((b) => b.classList.contains("active") && b.offsetWidth);
    if (!act) { th.style.opacity = "0"; th._r = null; return; }
    const ul = g.classList.contains("j-mode");
    const r = { x: act.offsetLeft, y: ul ? act.offsetTop + act.offsetHeight - 2 : act.offsetTop, w: act.offsetWidth, h: ul ? 2 : act.offsetHeight };
    const k = keyOf(g), prev = last.get(k), cur = th._r;
    last.set(k, r);
    if (same(cur, r)) return;
    const set = (q) => { th.style.transform = `translate(${q.x}px, ${q.y}px)`; th.style.width = q.w + "px"; th.style.height = q.h + "px"; th._r = q; };
    const still = (q) => { g.classList.add("sl-still"); set(q); th.style.opacity = "1"; void th.offsetWidth; g.classList.remove("sl-still"); };
    if (!ul) th.style.borderRadius = getComputedStyle(act).borderRadius;
    const start = cur || (animate ? prev : null); // a group drawn again starts where its highlight last was
    if (!start || same(start, r)) { still(r); return; }
    if (!cur) still(start);
    set(r);
  }
  const placeAll = (animate) => document.querySelectorAll(".segmented, .tabs").forEach((g) => place(g, animate));
  new MutationObserver(() => placeAll(true)).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
  addEventListener("resize", () => placeAll(false));
  if (document.fonts) document.fonts.ready.then(() => placeAll(false));
  placeAll(false);
})();

/* no browser autofill bar (🔑 · 💳 · 📍) over the keyboard: nothing here is a login, card or address field */
(() => {
  const off = (root) => root.querySelectorAll && root.querySelectorAll("input:not([type=password]):not([autocomplete=off]), textarea:not([autocomplete=off]), form:not([autocomplete=off])").forEach((el) => {
    el.setAttribute("autocomplete", "off");
    el.setAttribute("data-lpignore", "true");
    el.setAttribute("data-form-type", "other");
  });
  off(document);
  new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => { if (n.nodeType === 1) { off(n); if (n.matches && n.matches("input, textarea, form")) off(n.parentNode || document); } }))).observe(document.body, { childList: true, subtree: true });
})();


/* ---------- phone 목록: 메모 = only the items that carry a memo ---------- */
function hasMemoEv(ev) {
  const p = ev.extendedProps || {};
  try {
    if (p.kind === "todo") { const t = window.Workspace && Workspace.todoById && Workspace.todoById(p.refId); return !!(t && (t.memo || "").trim()); }
    if (p.kind === "log") { const l = window.Workspace && Workspace.logById && Workspace.logById(p.refId); return !!(l && (l.memo || "").trim()); }
    if (p.kind) return false;
    return !!(p.description || "").replace(/<[^>]*>/g, "").trim();
  } catch (e) { return false; }
}
let memoOnly = false;
function memoOnlyApply() {
  const cal = document.getElementById("calendar");
  if (!cal) return;
  const onList = memoOnly && typeof calendar !== "undefined" && calendar && calendar.view.type === "phoneList";
  cal.classList.toggle("memo-only", onList);
  // a day with nothing left shows no heading either
  let head = null, any = false, total = 0;
  const flush = () => { if (head) head.classList.toggle("mo-empty", onList && !any); };
  cal.querySelectorAll(".fc-list-table tr").forEach((tr) => {
    if (tr.classList.contains("fc-list-day")) { flush(); head = tr; any = false; return; }
    if (tr.classList.contains("fc-list-event") && tr.classList.contains("has-memo")) { any = true; total++; }
  });
  flush();
  let none = cal.querySelector(".mo-none");
  if (onList && !total) {
    if (!none) { none = document.createElement("div"); none.className = "mo-none"; none.textContent = "이 기간에 메모가 있는 항목이 없어요"; (cal.querySelector(".fc-list .fc-scroller") || cal.querySelector(".fc-list") || cal).prepend(none); }
  } else if (none) none.remove();
}
function setMemoOnly(v) {
  memoOnly = v;
  const b = document.getElementById("calMemoBtn");
  if (b && document.body.classList.contains("ph")) b.classList.toggle("active", v && calendar && calendar.view.type === "phoneList");
  memoOnlyApply();
}
(function memoOnlyHook() {
  const b = document.getElementById("calMemoBtn");
  if (!b || typeof calendar === "undefined" || !calendar) return setTimeout(memoOnlyHook, 300);
  // on the phone list, 메모 filters instead of opening the memo panel
  b.addEventListener("click", (e) => {
    if (!document.body.classList.contains("ph") || calendar.view.type !== "phoneList") return;
    e.stopImmediatePropagation(); e.preventDefault();
    setMemoOnly(!memoOnly);
  }, true);
  calendar.on("datesSet", () => { if (calendar.view.type !== "phoneList" && memoOnly) setMemoOnly(false); else setTimeout(memoOnlyApply, 0); });
  calendar.on("eventsSet", () => setTimeout(memoOnlyApply, 0));
})();
