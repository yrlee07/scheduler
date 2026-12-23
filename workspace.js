/* Projects, to-dos and journal.
 * Stored only on this PC (data/local/*.json via the Python bridge) and never sent to Google.
 * Events can still be tagged with a project name; that tag is what links them to a project here. */
(function () {
  const PROJ_COLORS = ["#4f8cff", "#3ecf8e", "#f5b94a", "#a78bfa", "#f2667a", "#2ec4d6", "#f08a4b", "#8a94a8"];
  const STATUS = { active: "진행 중", paused: "대기", done: "완료" };
  const STATUS_ORDER = { active: 0, paused: 1, done: 2 };
  const DOW = "일월화수목금토";

  const local = { projects: [], todos: [], logs: [], journal: {}, expenses: [], settings: { categories: [], cards: [], expCats: [] }, assets: { accounts: [], snaps: [], goals: [] } };
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const todayStr = () => ymd(new Date());
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const parseDay = (s) => new Date(s + "T00:00");
  const fmtTime = (s) => hm(new Date(s)); // 24h

  let ready = false;
  let tab = "calendar";
  let selProject = null; // null = "모든 할 일"
  let jDate = todayStr();
  let jMonth = parseDay(jDate); jMonth.setDate(1);
  let showDoneTodos = false;
  let selTodo = null;      // to-do whose memo is open in the right panel
  let memoPanel = null;    // redraws the right panel of the open project
  let eventsCache = null; // { at, list } for project event lookups
  let phoneMemo = false;  // phone: a memo picked in the memo list fills the screen

  /* ---------- persistence ---------- */
  const timers = {};
  function persist(name, delay = 350, onDone) {
    if (name === "projects") syncColors();
    if ((name === "todos" || name === "projects" || name === "logs") && typeof calendar !== "undefined" && calendar && calendar.getEventSourceById) {
      const src = calendar.getEventSourceById("local"); if (src) src.refetch();
    }
    if ((name === "todos" || name === "logs") && typeof loadToday === "function") { clearTimeout(persist.today); persist.today = setTimeout(loadToday, 200); }
    clearTimeout(timers[name]);
    timers[name] = setTimeout(async () => {
      timers[name] = null;
      try { saving++; await writeFile(name); if (onDone) onDone(true); }
      catch (e) { toast("저장 실패: " + e.message, true); if (onDone) onDone(false); }
      finally { saving--; }
    }, delay);
  }
  function flush(name) {
    if (!timers[name]) return;
    clearTimeout(timers[name]); timers[name] = null;
    saving++;
    writeFile(name).catch(() => {}).finally(() => { saving--; });
  }
  /* ---------- writing a file without losing edits made elsewhere (other PC, phone) ----------
     base[name] is the copy last read from / written to the file. Before writing, if the file changed since,
     it is read again and merged item by item (3-way): what I changed wins, what they changed is kept,
     items added on either side stay, items deleted on one side (and untouched on the other) go. */
  const base = {};
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  const idList = (v) => Array.isArray(v) && v.every((x) => isObj(x) && x.id != null);
  function merge3(b, m, t) {
    if (same(m, b)) return t;      // only they changed (or nobody)
    if (same(t, b) || same(m, t)) return m; // only I changed
    if (idList(m) && idList(t) && (b === undefined || idList(b))) {
      const bm = new Map((b || []).map((x) => [x.id, x])), tm = new Map(t.map((x) => [x.id, x])), mm = new Map(m.map((x) => [x.id, x]));
      const out = [];
      m.forEach((x) => {
        const bx = bm.get(x.id), tx = tm.get(x.id);
        if (tx) out.push(merge3(bx, x, tx));
        else if (!bx || !same(x, bx)) out.push(x); // new here, or edited here after they deleted it
      });
      t.forEach((x) => {
        if (mm.has(x.id)) return;
        const bx = bm.get(x.id);
        if (!bx || !same(x, bx)) out.push(x); // new there, or edited there after I deleted it
      });
      return out;
    }
    if (isObj(m) && isObj(t)) {
      const bo = isObj(b) ? b : {}, out = {};
      new Set([...Object.keys(m), ...Object.keys(t)]).forEach((k) => {
        const inM = k in m, inT = k in t, bv = bo[k];
        if (inM && inT) out[k] = merge3(bv, m[k], t[k]);
        else if (inM) { if (!(k in bo) || !same(m[k], bv)) out[k] = m[k]; }
        else if (!(k in bo) || !same(t[k], bv)) out[k] = t[k];
      });
      return out;
    }
    return m; // both changed the same plain value: mine (the newer save) wins
  }
  const writing = {};
  function writeFile(name) {
    let tries = 0;
    const run = async () => {
      const now = await call("local_stamps").catch(() => null);
      if (now && stamps[name] !== undefined && now[name] && now[name] !== stamps[name]) {
        const theirs = await call("local_load", name).catch(() => undefined);
        if (theirs !== undefined && theirs !== null) {
          const merged = merge3(base[name], local[name], theirs);
          if (!same(merged, local[name])) { applyLoaded(name, merged); setTimeout(redrawAll, 0); }
        }
      }
      const snap = clone(local[name]);
      let r;
      try { r = await call("local_save", name, local[name]); }
      catch (e) {
        // the file changed between reading and writing (phone ↔ OneDrive): read, merge and write again
        if (e.message === "CONFLICT" && (tries = (tries || 0) + 1) < 4) { stamps[name] = "?"; return run(); }
        throw e;
      }
      if (typeof r === "string") stamps[name] = r;
      base[name] = snap;
    };
    writing[name] = (writing[name] || Promise.resolve()).catch(() => {}).then(run);
    return writing[name];
  }
  // a 저장 button: write the file right now and show "저장됨 ✓" on the button for a moment
  function saveNow(name, b) {
    persist(name, 0); flush(name);
    if (!b) return;
    if (!b.dataset.lbl) b.dataset.lbl = b.textContent;
    b.textContent = "저장됨 ✓"; b.classList.add("saved");
    clearTimeout(b._t); b._t = setTimeout(() => { b.textContent = b.dataset.lbl; b.classList.remove("saved"); }, 1400);
  }

  /* ---------- shared data: several PCs use one data folder (OneDrive) ---------- */
  // when another PC saves, its files change; pick that up when this window comes back or every 20 s
  let stamps = {}, saving = 0, checking = false;
  const busy = () =>
    saving > 0 || Object.values(timers).some(Boolean) ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement && document.activeElement.tagName) ||
    ["modalOverlay", "settingsOverlay", "assetOverlay"].some((id) => $(id) && !$(id).classList.contains("hidden"));
  async function checkExternal() {
    if (!ready || checking || busy()) return;
    checking = true;
    try {
      const now = await call("local_stamps").catch(() => null);
      if (!now || busy()) return;
      const changed = Object.keys(now).filter((n) => n in stamps && now[n] !== stamps[n]);
      if (!changed.length) return;
      const vals = await Promise.all(changed.map((n) => call("local_load", n).catch(() => undefined)));
      if (busy()) return; // started editing meanwhile: try again next time
      changed.forEach((n, i) => { if (vals[i] !== undefined && vals[i] !== null) { applyLoaded(n, vals[i]); base[n] = clone(vals[i]); } stamps[n] = now[n]; });
      redrawAll();
      toast("다른 PC에서 바뀐 내용을 불러왔어요");
    } finally { checking = false; }
  }
  function redrawAll() {
    new Set(local.projects.map(parentOf).filter(Boolean)).forEach(renumber);
    syncColors();
    if (typeof calendar !== "undefined" && calendar) { const src = calendar.getEventSourceById("local"); if (src) src.refetch(); }
    eventsCache = null;
    renderProjectList();
    renderSide();
    if (tab === "projects") renderProjectsPage();
    if (tab === "journal") renderJournal();
  }

  /* ---------- projects ---------- */
  const projById = (id) => local.projects.find((p) => p.id === id);
  // sub-projects always wear the colour of their top-level project; their own colour comes back if they become top-level
  function syncColors() {
    local.projects.forEach((p) => {
      if (parentOf(p)) { if (p.ownColor === undefined) p.ownColor = p.color; p.color = rootOf(p).color; }
      else if (p.ownColor !== undefined) { p.color = p.ownColor; delete p.ownColor; }
    });
  }
  const findProject = (name) => local.projects.find((p) => p.name === name || (p.aliases || []).includes(name));
  function sortedProjects() {
    return [...local.projects].sort((a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      (a.due || "9999").localeCompare(b.due || "9999") ||
      a.name.localeCompare(b.name, "ko"));
  }
  /* sub-projects: each project may have a parentId */
  const parentOf = (p) => (p.parentId && projById(p.parentId) ? p.parentId : null);
  // top-level projects keep the status/due order; sub-projects follow their priority number
  const childrenOf = (id) => {
    const kids = sortedProjects().filter((p) => parentOf(p) === id);
    return id === null ? kids.sort((a, b) => (a.rorder || 1e9) - (b.rorder || 1e9)) : kids.sort((a, b) => (a.order || 1e9) - (b.order || 1e9));
  };
  function renumberRoots() { childrenOf(null).forEach((p, i) => { p.rorder = i + 1; }); }
  // drag-and-drop reordering for project cards, index tabs and sub-project cards
  let dragId = null;
  function makeDraggable(el, id, getList, apply) {
    el.draggable = true;
    el.dataset.dragId = id;
    el.addEventListener("dragstart", (e) => { dragId = id; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", id); setTimeout(() => el.classList.add("dragging"), 0); });
    el.addEventListener("dragend", () => { dragId = null; el.classList.remove("dragging"); document.querySelectorAll(".drop-before,.drop-after").forEach((x) => x.classList.remove("drop-before", "drop-after")); });
    el.addEventListener("dragover", (e) => {
      if (!dragId || dragId === id || !getList().some((p) => p.id === dragId)) return;
      e.preventDefault();
      const r = el.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
      el.classList.toggle("drop-after", after); el.classList.toggle("drop-before", !after);
    });
    el.addEventListener("dragleave", () => el.classList.remove("drop-before", "drop-after"));
    el.addEventListener("drop", (e) => {
      if (!dragId || dragId === id) return;
      e.preventDefault();
      const after = el.classList.contains("drop-after");
      el.classList.remove("drop-before", "drop-after");
      const list = getList().filter((p) => p.id !== dragId);
      const moving = projById(dragId);
      if (!moving) return;
      let at = list.findIndex((p) => p.id === id);
      if (at < 0) return;
      list.splice(after ? at + 1 : at, 0, moving);
      smooth(() => { apply(list, moving, id); persist("projects"); renderProjectsPage(); renderSide(); });
    });
  }
  function renumber(parentId) {
    if (parentId === null || parentId === undefined) return;
    childrenOf(parentId).forEach((c, i) => { c.order = i + 1; });
  }
  function setOrder(p, n) {
    const sibs = childrenOf(parentOf(p)).filter((x) => x !== p);
    sibs.splice(Math.max(0, Math.min(n - 1, sibs.length)), 0, p);
    sibs.forEach((c, i) => { c.order = i + 1; });
  }

  /* ---------- themed dropdown (replaces native <select>) ---------- */
  let openMenu = null;
  function closeMenu() {
    if (!openMenu) return;
    openMenu.remove(); openMenu = null;
    document.removeEventListener("mousedown", outsideMenu, true);
  }
  function outsideMenu(e) { if (openMenu && !openMenu.contains(e.target) && !openMenu._btn.contains(e.target)) closeMenu(); }
  window.addEventListener("resize", closeMenu);
  document.addEventListener("scroll", (e) => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);
  // creatable: { placeholder, onCreate(name) -> option } adds a type-to-create box on top of the menu
  function dropdown({ value, options, onChange, cls = "", placeholder = "선택", title, footer, creatable }) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "dd " + cls;
    if (title) btn.title = title;
    const paint = () => {
      const o = options.find((x) => x.value === value);
      btn.innerHTML = `${o && o.color ? '<span class="dd-dot"></span>' : ""}<span class="dd-label"></span><span class="dd-caret">⌄</span>`;
      btn.querySelector(".dd-label").textContent = o ? o.short || o.label : placeholder;
      btn.style.setProperty("--c", o && o.color ? o.color : "transparent");
      btn.classList.toggle("empty", !o || o.value === "");
      btn.classList.toggle("set", !!(o && o.value !== "" && o.color));
      btn.classList.toggle("gone", !!(o && o.muted));
    };
    paint();
    const open = () => {
      closeMenu();
      const m = document.createElement("div");
      m.className = "dd-menu"; m._btn = btn;
      options.forEach((o) => {
        const it = document.createElement("button");
        it.type = "button";
        it.className = "dd-item" + (o.value === value ? " sel" : "") + (o.muted ? " muted" : "");
        it.style.paddingLeft = `${10 + (o.indent || 0) * 16}px`;
        it.innerHTML = `${o.indent ? '<span class="dd-branch">└</span>' : ""}${o.color ? `<span class="dd-dot" style="--c:${o.color}"></span>` : ""}<span class="dd-text"></span><span class="dd-check">${o.value === value ? "✓" : ""}</span>`;
        it.querySelector(".dd-text").textContent = o.label;
        it.onclick = () => {
          closeMenu(); btn.focus();
          if (o.value !== value) { value = o.value; paint(); onChange(value); }
        };
        m.appendChild(it);
      });
      if (footer) {
        const f = document.createElement("button");
        f.type = "button"; f.className = "dd-item dd-foot"; f.textContent = footer.label;
        f.onclick = () => { closeMenu(); footer.onClick(); };
        m.appendChild(f);
      }
      document.body.appendChild(m);
      const r = btn.getBoundingClientRect();
      m.style.minWidth = Math.max(r.width, 150) + "px";
      m.style.left = Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + "px";
      if (innerHeight - r.bottom < m.offsetHeight + 12 && r.top > m.offsetHeight + 12) { m.style.top = r.top - m.offsetHeight - 6 + "px"; m.classList.add("up"); }
      else m.style.top = r.bottom + 6 + "px";
      openMenu = m;
      document.addEventListener("mousedown", outsideMenu, true);
      const items = [...m.querySelectorAll(".dd-item")];
      if (creatable) {
        const box = document.createElement("input");
        box.className = "dd-new"; box.placeholder = creatable.placeholder || "새 항목 입력 후 Enter"; box.maxLength = 20;
        m.insertBefore(box, m.firstChild);
        items.unshift(box);
        const optItems = [...m.querySelectorAll(".dd-item:not(.dd-foot)")];
        box.oninput = () => {
          const q = box.value.trim().toLowerCase();
          optItems.forEach((it, i) => it.classList.toggle("hidden", !!q && !options[i].label.toLowerCase().includes(q)));
        };
        box.onkeydown = (e) => {
          if (e.isComposing || e.key !== "Enter") return;
          e.preventDefault(); e.stopPropagation();
          const name = box.value.trim();
          if (!name) return;
          let o = options.find((x) => x.value !== "" && x.label === name);
          if (!o) { o = creatable.onCreate(name); if (!o) return; options.push(o); }
          closeMenu(); btn.focus();
          if (o.value !== value) { value = o.value; paint(); onChange(value); }
        };
        box.focus();
      } else (m.querySelector(".sel") || items[0])?.focus();
      m.onkeydown = (e) => {
        const i = items.indexOf(document.activeElement);
        if (e.key === "ArrowDown") { e.preventDefault(); items[Math.min(i + 1, items.length - 1)].focus(); }
        else if (e.key === "ArrowUp") { e.preventDefault(); items[Math.max(i - 1, 0)].focus(); }
        else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(); btn.focus(); }
        else if (e.key === "Tab") { closeMenu(); btn.focus(); }
        e.stopPropagation();
      };
    };
    btn.onclick = (e) => { e.stopPropagation(); if (openMenu && openMenu._btn === btn) closeMenu(); else open(); };
    btn.onkeydown = (e) => { if (e.key === "ArrowDown") { e.preventDefault(); open(); } };
    return btn;
  }
  function descendantsOf(id, seen = new Set()) {
    const out = [];
    childrenOf(id).forEach((c) => { if (seen.has(c.id)) return; seen.add(c.id); out.push(c, ...descendantsOf(c.id, seen)); });
    return out;
  }
  function ancestorsOf(p) {
    const out = [];
    let cur = p && projById(parentOf(p));
    while (cur && !out.includes(cur)) { out.unshift(cur); cur = projById(parentOf(cur)); }
    return out;
  }
  const fold = new Set(store("projFold") || []);
  function toggleFold(id) {
    fold.has(id) ? fold.delete(id) : fold.add(id);
    store("projFold", [...fold]);
    renderSide(); renderProjectsPage();
  }

  function addProject(name, save = true, parentId = null) {
    name = (name || "").trim();
    if (!name) return null;
    const existing = findProject(name);
    if (existing) return existing;
    const parent = parentId && projById(parentId);
    const used = new Set(local.projects.map((p) => p.color));
    const color = parent ? parent.color : PROJ_COLORS.find((c) => !used.has(c)) || PROJ_COLORS[local.projects.length % PROJ_COLORS.length];
    const p = { id: uid(), name, color, status: "active", due: "", memo: "", aliases: [], parentId: parent ? parent.id : null, created: new Date().toISOString() };
    if (p.parentId) { renumber(p.parentId); p.order = childrenOf(p.parentId).length + 1; }
    else p.rorder = Math.max(0, ...local.projects.map((x) => x.rorder || 0)) + 1;
    local.projects.push(p);
    if (save) { persist("projects"); renderProjectList(); renderSide(); }
    return p;
  }
  function newProjectFlow(parentId = null, groupId) {
    if (parentId && typeof parentId !== "string") parentId = null; // called as an event handler
    const base = parentId ? "새 세부 프로젝트" : "새 프로젝트";
    let n = 1, name = base;
    while (findProject(name)) name = `${base} ${++n}`;
    const p = addProject(name, true, parentId);
    if (!parentId) { p.groupId = groupId !== undefined ? groupId : groupFilter || null; persist("projects"); }
    if (parentId) fold.delete(parentId);
    selProject = p.id; pjView = "proj"; store("pjView", "proj");
    showTab("projects");
    const el = document.querySelector(".pd-name");
    if (el) { el.focus(); el.select(); }
  }
  function todoCounts(pid, deep = false) {
    const ids = new Set([pid, ...(deep ? descendantsOf(pid).map((d) => d.id) : [])]);
    const list = local.todos.filter((t) => ids.has(t.projectId));
    return { open: list.filter((t) => !t.done).length, total: list.length, done: list.filter((t) => t.done).length };
  }
  function caret(p, visibleChildren) {
    const s = document.createElement("span");
    s.className = "caret";
    if (visibleChildren) {
      s.textContent = fold.has(p.id) ? "▸" : "▾";
      s.title = fold.has(p.id) ? "세부 프로젝트 펼치기" : "세부 프로젝트 접기";
      s.onclick = (e) => { e.stopPropagation(); toggleFold(p.id); };
    }
    return s;
  }

  /* ---------- sidebar project list ---------- */
  function renderSide() {
    renderSideRoutines();
    const ul = $("projSide");
    ul.innerHTML = "";
    // progress only: top-level projects that are not finished (sub-projects count toward their main project)
    const shown = childrenOf(null).filter((p) => p.status !== "done");
    $("projCount").textContent = shown.length ? String(shown.length) : "";
    if (!shown.length) {
      ul.insertAdjacentHTML("beforeend", '<li class="empty">＋ 첫 프로젝트 만들기</li>');
      ul.lastChild.onclick = () => newProjectFlow();
      return;
    }
    const walk = (parentId, depth, only) => {
      childrenOf(parentId).filter((p) => p.status !== "done" && (!only || only(p))).forEach((p) => {
        const li = document.createElement("li");
        const on = tab === "projects" && selProject && rootOf(projById(selProject)) === p;
        li.className = "side-prog" + (on ? " sel" : "") + (p.status === "paused" ? " paused" : "");
        li.style.setProperty("--c", p.color);
        const c = todoCounts(p.id, true), pct = projMeta(p).pct;
        li.innerHTML = `<div class="sp-top"><span class="dot"></span><span class="name">${esc(p.name)}</span>${ddBadge(p.due, p.status === "done")}<span class="n pct">${c.total || (p.milestones || []).length ? pct + "%" : "–"}</span></div><div class="sp-bar"><i style="width:${pct}%"></i></div><div class="sp-sub">${c.total ? `${c.done}/${c.total} 완료` : "할 일 없음"}</div>`;
        li.title = `${p.name} · ${STATUS[p.status]} · ${c.total ? `할 일 ${c.total}개 중 ${c.done}개 완료 · 남은 할 일 ${c.open}개` : "할 일 없음"}`;
        li.onclick = () => openProject(p.id);
        ul.appendChild(li);
      });
    };
    // grouped under small affiliation headings when any exist
    const gs = activeGroups();
    if (!gs.length) return walk(null, 0);
    [...gs, null].forEach((g) => {
      if (!shown.some((p) => groupOf(p) === g)) return;
      const h = document.createElement("li");
      h.className = "side-grp";
      h.style.setProperty("--g", g ? g.color : "var(--text-3)");
      h.innerHTML = '<span class="gdot"></span><span class="gname"></span>';
      h.querySelector(".gname").textContent = g ? g.name : "소속 없음";
      ul.appendChild(h);
      walk(null, 0, (p) => groupOf(p) === g);
    });
  }

  /* ---------- tabs (the app always starts on 캘린더) ---------- */
  const TABS = ["calendar", "projects", "memo", "journal"];
  function showTab(name) {
    if (!TABS.includes(name)) name = "calendar";
    // 기록 always opens on today; picking another day only lasts while the tab stays open
    if (name === "journal" && tab !== "journal" && jDate !== todayStr()) {
      flush("journal"); flush("expenses");
      jDate = todayStr();
      const m = parseDay(jDate); m.setDate(1);
      miniMonth = m;
    }
    if (name !== tab && memoOpen) { memoOpen = null; selTodo = null; } // a memo stays open only in its own tab (openMemoTab opens one after)
    tab = name;
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    TABS.forEach((n) => $("page-" + n).classList.toggle("hidden", n !== name));
    if (name === "calendar" && calendar) setTimeout(() => calendar.updateSize(), 0);
    if (name === "projects") renderProjectsPage();
    if (name === "memo") renderMemoTab();
    if (name === "calendar" && calMemoOn) renderCalMemo();
    if (name === "journal") renderJournal();
    else if (typeof renderMini === "function") renderMini();
    renderSide();
  }

  /* ---------- due chips (date picker hidden inside a label) ---------- */
  function dueInfo(due, done, time, end) {
    if (!due) return { text: "마감일", cls: "none" };
    const d = parseDay(due), t0 = startOfDay(new Date());
    const diff = Math.round((d - t0) / 86400000);
    const day = `${d.getMonth() + 1}/${d.getDate()} (${DOW[d.getDay()]})`;
    // with or without a time the chip looks the same: date (요일) + start time (the full range is in the tooltip)
    const text = time ? `${day} ${time}` : day;
    const full = day + (time ? ` ${time}${end ? "–" + end : ""}` : "");
    const cls = done ? "" : diff < 0 ? "over" : diff === 0 ? "today" : diff <= 3 ? "soon" : "";
    return { text, cls, full, day, time: time || "" };
  }
  // a to-do's time on its day: { start, end } (30 minutes when only a start is set), or null for a date-only to-do
  function todoRange(t) {
    if (!t.due || !t.time) return null;
    const start = new Date(`${t.due}T${t.time}`);
    let end = t.endTime ? new Date(`${t.due}T${t.endTime}`) : null;
    if (!end || !(end > start)) end = new Date(start.getTime() + 30 * 60000);
    return { start, end };
  }
  // date + optional time for a to-do: calendar grid and a "시간 [start] – [end]" row
  function openDuePop(owner, due, tm, onChange) {
    let month = parseDay(due || todayStr()); month.setDate(1);
    const box = document.createElement("div");
    box.className = "mini dp-pop due-pop";
    // to-dos and records take one time only (no end): a point in the day, shown in the calendar
    const apply = (date) => { const a = normTime(box.querySelector(".dp-t1").value) || null; closePopup(); onChange(date, date ? a : null, null); };
    const draw = () => {
      const keep = box.querySelector(".dp-t1") ? box.querySelector(".dp-t1").value : tm.time || "";
      const y = month.getFullYear(), m = month.getMonth(), gridStart = addDays(month, -month.getDay()), today = todayStr();
      let html = `<div class="mini-head"><button type="button" data-m="-1">‹</button><span class="m-title">${y}년 ${m + 1}월</span><button type="button" data-m="1">›</button></div><div class="mini-grid">`;
      DOWK.forEach((d) => (html += `<div class="dow">${d}</div>`));
      for (let i = 0; i < 42; i++) {
        const d = addDays(gridStart, i), k = ymd(d), cls = ["d"];
        if (d.getMonth() !== m) cls.push("out");
        if (d.getDay() === 0) cls.push("sun");
        if (d.getDay() === 6) cls.push("sat");
        if (k === today) cls.push("dp-today");
        if (k === due) cls.push("jsel");
        html += `<div class="${cls.join(" ")}" data-d="${k}">${d.getDate()}</div>`;
      }
      html += `</div><div class="dp-time"><span class="dp-tl">시간</span><input class="input dp-t1" placeholder="예: 14:00" maxlength="5" autocomplete="off" spellcheck="false"><button type="button" class="link-btn dp-notime" title="시간 없이 날짜만">✕</button></div>
        <div class="dp-hint muted">시간은 비워도 돼요 · ${tm.hideTime ? "시간은 캘린더에서만 보여요" : "입력 후 날짜를 누르거나 Enter"}</div>
        <div class="dp-foot"><button type="button" class="link-btn dp-today-btn">오늘</button>${due ? '<button type="button" class="link-btn dp-clear">마감일 지우기</button>' : ""}</div>`;
      box.innerHTML = html;
      box.querySelector(".dp-t1").value = keep;
      box.querySelectorAll("[data-m]").forEach((b) => (b.onclick = () => { month.setMonth(month.getMonth() + Number(b.dataset.m)); draw(); }));
      box.querySelectorAll("[data-d]").forEach((c) => (c.onclick = () => apply(c.dataset.d)));
      box.querySelector(".dp-today-btn").onclick = () => apply(today);
      const clr = box.querySelector(".dp-clear"); if (clr) clr.onclick = () => apply("");
      box.querySelector(".dp-notime").onclick = () => { box.querySelector(".dp-t1").value = ""; };
      box.querySelectorAll(".dp-time input").forEach((inp) => {
        inp.onblur = () => { const v = normTime(inp.value); if (v) inp.value = v; };
        inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); apply(due || today); } };
      });
    };
    draw();
    showPopup(box, owner);
  }
  // tm = { time, end }: the chip also sets a time and calls onChange(date, time, end)
  function dueChip(value, done, onChange, emptyText = "마감일", tm) {
    const label = document.createElement("label");
    // hideTime: a record's time is set here but only shown in the calendar
    const showT = tm && !tm.hideTime;
    const info = dueInfo(value, done, showT && tm.time, showT && tm.end);
    if (tm && tm.hideTime && tm.time) info.full = dueInfo(value, done, tm.time, tm.end).full;
    label.className = "due-chip " + info.cls + (showT && tm.time ? " timed" : "");
    // lists show the date only, so every chip is the same size; a set time is a small 🕑 (the time itself is in the tooltip and the calendar)
    label.innerHTML = `<span>${info.cls === "none" ? emptyText : '<i class="dc-ico">📅 </i>' + (info.time ? '<i class="dc-clock">🕑</i>' : "") + info.day}</span><input type="date">`;
    if (tm) {
      label.tabIndex = 0;
      const open = () => openDuePop(label, value, tm, onChange);
      label.onclick = (e) => { e.preventDefault(); open(); };
      label.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); open(); }
        else if ((e.key === "Delete" || e.key === "Backspace") && value) { e.preventDefault(); onChange("", null, null); }
      };
      label.oncontextmenu = (e) => { if (value) { e.preventDefault(); onChange("", null, null); } };
      label.title = value ? `${info.full}\n눌러서 날짜·시간 바꾸기 · 우클릭하면 지워요` : "마감일과 시간(선택)";
      label.querySelector("input").remove();
      return label;
    }
    label.querySelector("input").remove();
    label.tabIndex = 0;
    const pick = () => openDatePicker(label, value || "", (v) => onChange(v)); // the app's own picker, not the browser's
    label.onclick = (e) => { e.preventDefault(); pick(); };
    label.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); pick(); }
      else if ((e.key === "Delete" || e.key === "Backspace") && value) { e.preventDefault(); onChange(""); }
    };
    label.oncontextmenu = (e) => { if (value) { e.preventDefault(); onChange(""); } };
    if (value) label.title = "우클릭하면 날짜를 지워요";
    return label;
  }

  /* ---------- to-dos ---------- */
  // the mark goes round with each press: ☐ → ✓ done → ✕ didn't work out → ☐
  // ✕ is still "finished" (done stays true, so progress, lists and repeats treat it the same); only the mark differs
  const nextMark = (t) => (!t.done ? { done: true, fail: false } : !t.fail ? { fail: true } : { done: false, fail: false });
  const markTitle = (t) => (!t.done ? "완료 (한 번 더 누르면 ✕ 실패)" : !t.fail ? "✕ 실패로 표시" : "표시 지우기");
  function setTodo(t, patch) {
    const wasDone = !!t.done;
    Object.assign(t, patch);
    if ("done" in patch && !t.done) t.fail = false;
    if ("done" in patch && !t.done && wasDone && t.repDay) {
      local.todos = local.todos.filter((x) => x !== t);
      persist("todos"); renderProjectsPage(); renderSide(); refreshMemo(); calRefetchSoon();
      return;
    }
    if ("done" in patch) {
      t.doneAt = patch.done ? todayStr() : null;
      if (t.done && !wasDone && t.repeat) spawnNextRepeat(t);
      else if (!t.done && wasDone && t.nextId) dropNextRepeat(t);
    }
    persist("todos");
    renderProjectsPage();
    renderSide();
    refreshMemo();
    // the calendar may be on screen beside the list (메모 panel, day side…): draw the check and a repeat's next day there too
    if ("done" in patch || "fail" in patch || "due" in patch || "repeat" in patch) calRefetchSoon();
  }
  let calRefetchT = 0;
  function calRefetchSoon() {
    clearTimeout(calRefetchT);
    calRefetchT = setTimeout(() => { try { if (typeof calendar !== "undefined" && calendar) calendar.refetchEvents(); } catch (e) {} }, 60);
  }

  /* ---------- 반복 할 일: checking one makes the next one on the rule's next day (like a repeating event) ---------- */
  const RDOW = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  function nextRepeatDay(rule, fromKey, anchorKey, n) {
    const P = Object.fromEntries(String(rule).replace(/^RRULE:/, "").split(";").map((x) => x.split("=")));
    const iv = Math.max(1, +P.INTERVAL || 1);
    if (P.COUNT && n >= +P.COUNT) return null;
    const until = P.UNTIL ? `${P.UNTIL.slice(0, 4)}-${P.UNTIL.slice(4, 6)}-${P.UNTIL.slice(6, 8)}` : null;
    const f = new Date(fromKey + "T00:00"), a = new Date((anchorKey || fromKey) + "T00:00");
    const months = (d) => (d.getFullYear() - a.getFullYear()) * 12 + d.getMonth() - a.getMonth();
    let out = null;
    if (P.FREQ === "DAILY") out = addDays(f, iv);
    else if (P.FREQ === "WEEKLY") {
      const days = (P.BYDAY || RDOW[a.getDay()]).split(","), w0 = addDays(a, -a.getDay());
      for (let i = 1; i <= 7 * iv + 7 && !out; i++) {
        const d = addDays(f, i), wk = Math.round((addDays(d, -d.getDay()) - w0) / 6048e5);
        if (days.includes(RDOW[d.getDay()]) && wk % iv === 0) out = d;
      }
    } else if (P.FREQ === "MONTHLY") {
      for (let k = 1; k <= 120 && !out; k++) {
        const m0 = new Date(f.getFullYear(), f.getMonth() + k, 1);
        if (months(m0) % iv) continue;
        let d;
        const nth = P.BYDAY && P.BYDAY.match(/^(-?\d)([A-Z]{2})$/);
        if (nth) {
          const dow = RDOW.indexOf(nth[2]), no = +nth[1];
          if (no > 0) { d = new Date(m0.getFullYear(), m0.getMonth(), 1 + ((dow - m0.getDay() + 7) % 7) + (no - 1) * 7); }
          else { const last = new Date(m0.getFullYear(), m0.getMonth() + 1, 0); d = addDays(last, -((last.getDay() - dow + 7) % 7)); }
        } else d = new Date(m0.getFullYear(), m0.getMonth(), +P.BYMONTHDAY || a.getDate());
        if (d.getMonth() === m0.getMonth()) out = d;
      }
    } else if (P.FREQ === "YEARLY") {
      for (let k = 1; k <= 8 && !out; k++) {
        const y = f.getFullYear() + k;
        if ((y - a.getFullYear()) % iv) continue;
        const d = new Date(y, a.getMonth(), a.getDate());
        if (d.getMonth() === a.getMonth()) out = d;
      }
    }
    if (!out) return null;
    const key = ymd(out);
    return until && key > until ? null : key;
  }
  // one repeating to-do and every one it made share a chain id
  const chainOf = (t) => t.rid || t.id;
  const doneRepeatDay = (t, day) => local.todos.some((x) => x.repDay && x.rid === chainOf(t) && x.due === day);
  // a coming day checked on the calendar: a done to-do for that day (no rule of its own)
  function checkRepeatDay(t, day) {
    if (doneRepeatDay(t, day)) return;
    local.todos.push({ id: uid(), title: t.title, done: true, doneAt: todayStr(), due: day, time: t.time || null, endTime: t.endTime || null, projectId: t.projectId || null,
      category: t.category || null, msId: t.msId || null, memo: "", rid: chainOf(t), repDay: true, created: new Date().toISOString() });
    persist("todos"); renderProjectsPage(); renderSide(); refreshMemo(); calRefetchSoon();
    toast(`${md(day)} ‘${t.title}’ 완료`);
  }
  function spawnNextRepeat(t) {
    if (t.nextId && local.todos.some((x) => x.id === t.nextId)) return;
    const from = t.due || todayStr(), anchor = t.repeatFrom || from;
    let n = t.repeatN || 1, due = nextRepeatDay(t.repeat, from, anchor, n);
    // days already checked off on the calendar are skipped
    for (let i = 0; i < 400 && due && doneRepeatDay(t, due); i++) { n++; due = nextRepeatDay(t.repeat, due, anchor, n); }
    if (!due) { toast("반복이 끝났어요"); return; }
    const nx = { id: uid(), title: t.title, done: false, doneAt: null, due, time: t.time || null, endTime: t.endTime || null, projectId: t.projectId || null,
      category: t.category || null, msId: t.msId || null, memo: "", repeat: t.repeat, repeatFrom: anchor, repeatN: n + 1, rid: chainOf(t), created: new Date().toISOString() };
    if (t.groupId) Object.assign(nx, { groupId: t.groupId, gOrder: (t.gOrder || 0) + 0.5 });
    local.todos.push(nx);
    t.nextId = nx.id;
    toast(`다음 ‘${t.title}’을 ${md(due)}에 넣었어요`);
  }
  // un-checked again: the next one it made goes away (if it wasn't touched)
  function dropNextRepeat(t) {
    const nx = local.todos.find((x) => x.id === t.nextId);
    if (nx && !nx.done && !hasMemo(nx)) local.todos = local.todos.filter((x) => x !== nx);
    t.nextId = null;
  }
  const repeatLabel = (rule) => {
    const P = Object.fromEntries(String(rule).replace(/^RRULE:/, "").split(";").map((x) => x.split("=")));
    const iv = +P.INTERVAL || 1, unit = { DAILY: "일", WEEKLY: "주", MONTHLY: "개월", YEARLY: "년" }[P.FREQ] || "";
    return "반복 · " + (iv > 1 ? `${iv}${unit}마다` : { DAILY: "매일", WEEKLY: "매주", MONTHLY: "매월", YEARLY: "매년" }[P.FREQ] || "");
  };

  /* ---------- 기록: things that were done (not to-dos) — title, date, optional time / project / memo ---------- */
  const logRange = (l) => todoRange({ due: l.date, time: l.time, endTime: l.endTime });
  const byLogDate = (a, b) => (b.date || "").localeCompare(a.date || "") || (a.time || "99").localeCompare(b.time || "99") || (b.created || "").localeCompare(a.created || "");
  function setLog(l, patch) {
    Object.assign(l, patch);
    if (!l.date) l.date = todayStr();
    if (!l.time) { l.time = null; l.endTime = null; }
    persist("logs");
    renderProjectsPage(); renderSide(); refreshMemo();
  }
  function addLog(data) {
    const l = { id: uid(), title: data.title, date: data.date || todayStr(), time: data.time || null, endTime: data.time ? data.endTime || null : null,
      projectId: data.projectId || null, memo: data.memo || "", created: new Date().toISOString() };
    local.logs.push(l);
    persist("logs");
    renderProjectsPage(); renderSide();
    return l;
  }
  function deleteLog(l) {
    local.logs = local.logs.filter((x) => x !== l);
    if (memoOpen && memoOpen.item === l) closeMemo();
    persist("logs"); renderProjectsPage(); renderSide();
  }
  // a project picker for a row: chip of its project, or "프로젝트로" to move a general one into a project
  function projMover(item, save, done) {
    const opts = [{ value: "", label: "프로젝트 없음", short: "프로젝트로" }];
    const walk = (pid, depth) => childrenOf(pid).filter((x) => x.status !== "done").forEach((x) => { opts.push({ value: x.id, label: x.name, color: x.color, indent: depth }); walk(x.id, depth + 1); });
    walk(null, 0);
    return dropdown({
      value: "", options: opts, cls: "small proj-pick tproj", title: "프로젝트로 옮기기",
      onChange: (v) => { if (!v) return; save(v); toast(`‘${projById(v).name}’ 프로젝트로 옮겼어요`); if (done) done(); },
    });
  }
  function logRow(l, showProject) {
    const li = document.createElement("li");
    li.className = "todo log-row" + (memoOpen && memoOpen.item === l ? " sel" : "");
    li.dataset.id = l.id;
    const p = projById(l.projectId);
    li.innerHTML = `<span class="lmark" title="기록">✓</span><input class="ttitle" maxlength="200">`;
    li.querySelector(".ttitle").value = l.title;
    const slot = document.createElement("span");
    slot.className = "tchip-slot";
    if (showProject && p) {
      const chip = document.createElement("button");
      chip.type = "button"; chip.className = "chip"; chip.style.setProperty("--c", p.color);
      chip.textContent = p.name; chip.title = `${p.name} · 프로젝트로 이동`;
      chip.onclick = () => openProject(p.id);
      slot.appendChild(chip);
    } else if (showProject) slot.appendChild(projMover(l, (v) => setLog(l, { projectId: v })));
    li.appendChild(slot);
    li.appendChild(dueChip(l.date, true, (v, tm) => setLog(l, { date: v || todayStr(), time: tm || null, endTime: null }), "날짜", { time: l.time, hideTime: true, noEnd: true }));
    const memoBtn = document.createElement("button");
    memoBtn.type = "button";
    memoBtn.className = "tmemo" + ((l.memo || "").trim() ? " has" : "");
    memoBtn.title = (l.memo || "").trim() ? "메모 있음 · 열기" : "메모 열기"; memoBtn.textContent = "📝";
    memoBtn.onclick = (e) => { e.stopPropagation(); openMemo("log", l); };
    li.appendChild(swapBtn("log", l));
    li.appendChild(memoBtn);
    li.addEventListener("click", (e) => { if (e.target === li) openMemo("log", l); });
    const del = document.createElement("button");
    del.type = "button"; del.className = "tdel"; del.title = "삭제"; del.textContent = "✕";
    del.onclick = () => { deleteLog(l); toast("기록을 삭제했어요"); };
    li.appendChild(del);
    const ti = li.querySelector(".ttitle");
    ti.onkeydown = (e) => { if (e.key === "Enter") ti.blur(); if (e.key === "Escape") { ti.value = l.title; ti.blur(); } };
    ti.onchange = () => { const v = ti.value.trim(); if (v) { l.title = v; persist("logs"); refreshMemo(); } else ti.value = l.title; };
    return li;
  }
  // add a record: [text] [project] [date·time] — the date starts as today
  let logDraft = { key: "" };
  function logForm(fixedProjectId, choices) {
    const form = document.createElement("form");
    form.className = "todo-add log-add";
    form.innerHTML = '<span class="plus">✓</span><input class="ta-input" placeholder="기록하고 Enter" maxlength="200">';
    const dkey = String(fixedProjectId) + "|" + selProject + "|" + pjView;
    if (logDraft.key !== dkey) logDraft = { key: dkey, text: "", date: "", time: null, end: null, projectId: undefined, focus: false };
    let projectId = logDraft.projectId !== undefined ? logDraft.projectId : fixedProjectId === undefined ? null : fixedProjectId;
    const input = form.querySelector(".ta-input");
    input.value = logDraft.text;
    input.oninput = () => { logDraft.text = input.value; };
    input.onfocus = () => { logDraft.focus = true; taDraft.focus = false; };
    input.onblur = () => setTimeout(() => { if (input.isConnected) logDraft.focus = false; }, 0);
    if (logDraft.focus) requestAnimationFrame(() => { if (input.isConnected) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } });
    const back = () => requestAnimationFrame(() => input.focus());
    if (choices && choices.length > 1) {
      form.appendChild(dropdown({
        value: projectId, cls: "small proj-pick", title: "어느 프로젝트의 기록인가요?",
        options: choices.map((x, i) => ({ value: x.id, label: i ? x.name : `${x.name} (전체)`, short: x.name, color: x.color, indent: i ? 1 : 0 })),
        onChange: (v) => { projectId = v; logDraft.projectId = v; back(); },
      }));
    }
    if (fixedProjectId === undefined) {
      const opts = [{ value: "", label: "프로젝트 없음", short: "프로젝트" }];
      const walk = (pid, depth) => childrenOf(pid).forEach((x) => { opts.push({ value: x.id, label: x.name, color: x.color, indent: depth }); walk(x.id, depth + 1); });
      walk(null, 0);
      form.appendChild(dropdown({ value: projectId || "", options: opts, cls: "small proj-pick", title: "프로젝트", onChange: (v) => { projectId = v || null; logDraft.projectId = projectId; back(); } }));
    }
    const holder = document.createElement("span");
    holder.className = "ta-due";
    const draw = () => {
      holder.innerHTML = "";
      holder.appendChild(dueChip(logDraft.date || todayStr(), true, (v, tm) => { Object.assign(logDraft, { date: v, time: tm, end: null }); draw(); back(); }, "날짜", { time: logDraft.time, hideTime: true, noEnd: true }));
    };
    draw();
    form.appendChild(holder);
    form.onsubmit = (e) => {
      e.preventDefault();
      const title = input.value.trim();
      if (!title) return;
      const d = logDraft;
      logDraft = { key: dkey, text: "", date: d.date, time: null, end: null, projectId: d.projectId, focus: true };
      taDraft.focus = false;
      addLog({ title, date: d.date || todayStr(), time: d.time, endTime: d.end, projectId });
      const again = document.querySelector("#page-projects .log-add .ta-input");
      if (again) again.focus();
    };
    return form;
  }
  function logList(items, showProject, emptyText) {
    const ul = document.createElement("ul");
    ul.className = "todos log-list";
    let last = "";
    items.forEach((l) => {
      if (l.date !== last) {
        last = l.date;
        const d = parseDay(l.date), diff = Math.round((d - startOfDay(new Date())) / 86400000);
        ul.insertAdjacentHTML("beforeend", `<li class="log-day">${diff === 0 ? "오늘" : diff === -1 ? "어제" : ""} ${d.getMonth() + 1}/${d.getDate()} (${DOW[d.getDay()]})</li>`);
      }
      ul.appendChild(logRow(l, showProject));
    });
    if (!items.length) ul.innerHTML = `<li class="empty-row">${emptyText || "아직 기록이 없어요"}</li>`;
    markChips(ul);
    return ul;
  }

  /* ---------- memo drawer: a to-do's, a record's or a project's memo slides in from the right ---------- */
  // The memo is a card inside the page: the card it isn't about folds away and the memo takes the freed side
  // (📋 할 일 · 기록: to-dos | records | memo; a project: the calendar column turns into the memo).
  let memoOpen = null, memoEl = null; // { kind: "todo" | "log" | "proj", item } · the memo card element
  const memoHost = () => (tab === "memo" ? document.querySelector("#memoTop .memo-coll") : null)
    || (tab === "projects" ? document.querySelector("#projTop .memo-host") || document.querySelector("#projMain .pd-grid.memo-host") : null);
  const inColl = () => { const h = memoHost(); return !!h && h.classList.contains("memo-coll"); };
  function placeMemo(animate) {
    const host = memoHost(), d = memoEl;
    if (!host) return;
    let slot = host.querySelector(":scope > .slot-memo");
    if (!slot) { slot = document.createElement("div"); slot.className = "mslot slot-memo"; host.appendChild(slot); }
    if (d && memoOpen && d.parentNode !== slot) { slot.innerHTML = ""; slot.appendChild(d); }
    if (animate) void host.offsetWidth; else host.classList.add("no-anim");
    const k = memoOpen ? memoOpen.kind : host.dataset.mk || "todo";
    host.dataset.mk = k; // kept after closing, so the memo shrinks where it was
    ["todo", "log", "proj"].forEach((x) => host.classList.toggle("mk-" + x, x === k));
    host.classList.toggle("memo-on", !!memoOpen);
    if (!animate) setTimeout(() => host.classList.remove("no-anim"), 60);
    if (animate && host.classList.contains("pd-grid")) setTimeout(() => { if (projCal) projCal.updateSize(); }, 360);
  }
  function closeMemo() {
    if (inColl()) { phoneMemo = false; document.querySelectorAll(".memo-coll.m-open").forEach((w) => w.classList.remove("m-open")); return; } // the memo list always shows one memo (phone: ✕ goes back to the list)
    memoOpen = null; selTodo = null;
    document.querySelectorAll("#page-projects .todo.sel").forEach((li) => li.classList.remove("sel"));
    placeMemo(true);
  }
  // a memo was saved: redraw the lists that show it (title · preview · date), keeping the memo open
  function refreshMemoLists() {
    if (tab === "memo") renderMemoTab();
    else if (tab === "projects") renderProjectsPage();
    if (calMemoOn) renderCalMemo();
    if (typeof renderMini === "function") renderMini();
  }
  function refreshMemo() { if (memoOpen) openMemo(memoOpen.kind, memoOpen.item, true); }
  function openMemo(kind, item, redraw) {
    if (!redraw && memoOpen && memoOpen.item === item && !inColl()) return closeMemo();
    const alive = kind === "todo" ? local.todos.includes(item) : kind === "log" ? local.logs.includes(item) : local.projects.includes(item);
    if (!alive) { memoOpen = null; return closeMemo(); }
    memoOpen = { kind, item };
    selTodo = kind === "todo" ? item.id : null;
    let d = memoEl;
    if (!d) {
      d = document.createElement("section");
      d.id = "memoDrawer"; d.className = "card memo-pane"; memoEl = d;
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && memoOpen && !inColl() && !document.querySelector(".dd-menu") && !popup) closeMemo(); });
    }
    if (!memoHost() && tab === "projects" && pjView === "dash") { pjView = "items"; store("pjView", "items"); renderProjectsPage(); }
    const keepFocus = d.contains(document.activeElement) && document.activeElement.classList.contains("md-memo");
    if (keepFocus) return; // typing: nothing to redraw
    const head = kind === "todo" ? "📝 할 일 메모" : kind === "log" ? "📝 기록 메모" : "📁 프로젝트 메모";
    const owner = kind === "proj" ? item : projById(item.projectId);
    d.innerHTML = `<div class="md-head"><span class="md-kind">${head}</span><span class="spacer"></span>${tab === "memo" ? "" : '<button type="button" class="link-btn md-to-tab" title="메모 모아보기 탭에서 보기">📄 메모 모아보기에서 보기 ›</button>'}<button type="button" class="icon-btn md-close" title="닫기 (Esc)">✕</button></div>
      ${kind === "proj" ? `<div class="md-title-line"><span class="chip" style="--c:${item.color}"></span></div>` : `<div class="md-row">${kind === "todo" ? `<button type="button" class="tcheck${item.done ? " on" : ""}${item.fail ? " fail" : ""}" title="${markTitle(item)}"></button>` : '<span class="lmark">✓</span>'}<input class="md-title" maxlength="200"></div>
      <div class="md-meta"></div>`}
      <textarea class="input md-memo" placeholder="${kind === "proj" ? "목표, 진행 상황, 참고 링크 등" : kind === "log" ? "어떻게 했는지, 결과, 참고 링크 등" : "이 할 일의 조건, 결과, 참고 링크 등"}"></textarea>
      <div class="md-foot"><span class="spacer"></span><button type="button" class="btn-primary small md-save" title="저장 (Ctrl+Enter)">저장</button></div>`;
    d.querySelector(".md-close").onclick = closeMemo;
    const toTab = d.querySelector(".md-to-tab");
    if (toTab) toTab.onclick = () => openMemoOf(kind, item.id);
    const memo = d.querySelector(".md-memo");
    d.querySelector(".md-save").onclick = (ev) => {
      const ti = d.querySelector(".md-title");
      if (ti && ti.onchange) ti.onchange();
      item.memo = memo.value; markRow();
      saveNow(file, ev.currentTarget);
      refreshMemoLists(); // the lists on the left show it at once
    };
    memo.value = item.memo || "";
    // Enter = a new line, Ctrl+Enter = 저장 (same as everywhere)
    d.onkeydown = (e) => {
      if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.isComposing) return;
      e.preventDefault(); e.stopPropagation();
      d.querySelector(".md-save").click();
    };
    const file = kind === "todo" ? "todos" : kind === "log" ? "logs" : "projects";
    const markRow = () => {
      const b = document.querySelector(`#page-projects .todo[data-id="${item.id}"] .tmemo`);
      if (b) { const has = kind === "todo" ? hasMemo(item) : !!(item.memo || "").trim(); b.classList.toggle("has", has); b.title = has ? "메모 있음 · 열기" : "메모 열기"; }
    };
    memo.oninput = () => { item.memo = memo.value; persist(file, 600); markRow(); };
    memo.onblur = () => flush(file);
    if (kind === "proj") d.querySelector(".chip").textContent = item.name;
    else {
      const ti = d.querySelector(".md-title");
      ti.value = item.title;
      ti.onkeydown = (e) => { if (e.key === "Enter") ti.blur(); };
      ti.onchange = () => {
        const v = ti.value.trim();
        if (!v) { ti.value = item.title; return; }
        item.title = v; persist(file);
        const row = document.querySelector(`#page-projects .todo[data-id="${item.id}"] .ttitle`); if (row) row.value = v;
      };
      const meta = d.querySelector(".md-meta");
      if (owner) { const c = document.createElement("span"); c.className = "chip"; c.style.setProperty("--c", owner.color); c.textContent = owner.name; meta.appendChild(c); }
      if (kind === "todo") {
        d.querySelector(".tcheck").onclick = () => setTodo(item, nextMark(item));
        meta.appendChild(catSelect(item.category, (v) => { item.category = v || null; persist("todos"); renderProjectsPage(); }, "tag"));
        meta.appendChild(dueChip(item.due, item.done, (v, tm, te) => setTodo(item, { due: v, time: tm || null, endTime: te || null }), "마감일", { time: item.time, end: item.endTime }));
      } else meta.appendChild(dueChip(item.date, true, (v, tm) => setLog(item, { date: v || todayStr(), time: tm || null, endTime: null }), "날짜", { time: item.time, hideTime: true, noEnd: true }));
    }
    document.querySelectorAll("#page-projects .todo").forEach((li) => li.classList.toggle("sel", li.dataset.id === item.id));
    if (redraw && d.isConnected) return; // content refreshed in place
    placeMemo(!redraw);
    if (!redraw) setTimeout(() => memo.focus({ preventScroll: true }), 60);
  }
  /* ---------- to-do categories (deleting only hides them from the picker) ---------- */
  const DEFAULT_CATS = [["조사", "#2ec4d6"], ["실험", "#3ecf8e"], ["정리", "#f5b94a"], ["보고", "#a78bfa"]];
  const DEFAULT_CARDS = [["체크카드", "#3ecf8e", "check"], ["신용카드", "#4f8cff", "credit", 1, 15], ["현금", "#f5b94a", "cash"]];
  const DEFAULT_EXP_CATS = [["식비", "#f08a4b"], ["카페·간식", "#a78bfa"], ["교통", "#2ec4d6"], ["생활", "#3ecf8e"], ["쇼핑", "#f2667a"], ["의료", "#4f8cff"], ["기타", "#8a94a8"]];
  let lastCat = "";
  let taDraft = { key: "" };
  const cats = () => local.settings.categories;
  const catById = (id) => cats().find((c) => c.id === id);
  function catSelect(value, onChange, cls) {
    const cur = catById(value);
    const list = cats().filter((c) => !c.deleted || c.id === value);
    return dropdown({
      value: cur ? cur.id : "",
      options: [{ value: "", label: "카테고리 없음", short: "카테고리" },
        ...list.map((c) => ({ value: c.id, label: c.deleted ? `${c.name} (삭제됨)` : c.name, short: c.name, color: c.color, muted: c.deleted }))],
      cls: "cat-pick " + (cls || ""), title: "카테고리",
      onChange,
      footer: { label: "⚙ 카테고리 편집", onClick: () => openSettings("todo") },
    });
  }
  /* ---------- settings window: categories on the left, the chosen category on the right ---------- */
  const SET_CATS = [
    { id: "look", ico: "🎨", name: "화면", desc: "강조 색과 라이트·다크 모드를 바꿔요." },
    { id: "todo", ico: "✅", name: "할 일", desc: "할 일에 붙이는 카테고리를 관리해요." },
    { id: "project", ico: "📁", name: "프로젝트", desc: "메인 프로젝트를 묶는 소속(대학원, 회사 …)을 관리해요." },
    { id: "routine", ico: "🔁", name: "루틴", desc: "주 시작 요일, 달성률 기준선, 사이드바 ‘오늘 루틴’ 표시를 정해요." },
    { id: "diary", ico: "📔", name: "일기", desc: "일기 칸을 켜고 끄고, 순서와 이름을 바꾸고, 나만의 칸을 더해요." },
    { id: "money", ico: "💰", name: "가계부", desc: "한 달 예산, 결제 수단, 지출 분류를 정해요." },
    { id: "calendar", ico: "📅", name: "캘린더", desc: "연결된 구글 계정과 일정 내려받기를 관리해요." },
    { id: "info", ico: "ℹ️", name: "정보", desc: "데이터가 저장되는 곳과 앱 정보예요." },
  ];
  // old section names still open the right category
  const SEC_CAT = { accent: "look", look: "look", motion: "look", todo: "todo", groups: "project", project: "project", routine: "routine", diary: "diary", budget: "money", money: "money", expcat: "money", calendar: "calendar", info: "info" };
  let setCat = SEC_CAT[store("setCat")] || "look";
  let setQuery = "";
  function openSettings(section) {
    let ov = $("settingsOverlay");
    if (!ov) {
      ov = document.createElement("div");
      ov.id = "settingsOverlay"; ov.className = "overlay";
      ov.onmousedown = (e) => { if (e.target === ov) closeSettings(); };
      document.body.appendChild(ov);
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !ov.classList.contains("hidden") && !document.querySelector(".dd-menu")) closeSettings(); });
    }
    if (typeof section === "string" && SEC_CAT[section]) setCat = SEC_CAT[section];
    store("setCat", setCat);
    setQuery = "";
    ov.classList.remove("hidden");
    buildSettingsShell();
    const box = ov.querySelector(".set-body");
    const target = typeof section === "string" && box.querySelector(`[data-sec="${section}"]`);
    if (target && target !== box.firstElementChild) {
      box.scrollTop = target.offsetTop - box.offsetTop - 8;
      target.classList.add("flash");
      setTimeout(() => target.classList.remove("flash"), 1200);
    }
  }
  function closeSettings() {
    $("settingsOverlay").classList.add("hidden");
    flush("settings");
    renderSide();
    renderProjectsPage();
    if (tab === "journal") renderJournal();
  }
  const ACCENTS = ["#4f8cff", "#6c7bff", "#9b6dff", "#d16bff", "#ec5c9a", "#f2667a", "#f08a4b", "#e8b53a", "#3ecf8e", "#14b8a6", "#2ec4d6", "#8a94a8"];
  const DEFAULT_ACCENT = "#4f8cff";
  function setAccent(c) {
    const root = document.documentElement;
    if (!c || c.toLowerCase() === DEFAULT_ACCENT) { root.style.removeProperty("--accent-user"); store("accent", null); }
    else { root.style.setProperty("--accent-user", c); store("accent", c); }
    if (calendar) calendar.render();
  }
  /* ---------- color picker (instead of the system one): saturation/brightness square, hue bar, presets, recent, #HEX or RGB ---------- */
  const CP_PRESETS = ["#f2667a", "#f08a4b", "#f5b94a", "#e8d44d", "#3ecf8e", "#14b8a6", "#2ec4d6", "#4f8cff", "#6c7bff", "#a78bfa", "#ec5c9a", "#8a94a8"];
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  function parseHex(s) {
    s = String(s || "").trim().replace(/^#/, "");
    if (/^[0-9a-f]{3}$/i.test(s)) s = s.split("").map((c) => c + c).join("");
    return /^[0-9a-f]{6}$/i.test(s) ? "#" + s.toLowerCase() : null;
  }
  const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const rgbToHex = (r, g, b) => "#" + [r, g, b].map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("");
  function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    let h = 0;
    if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(h * 60 + 360) % 360, mx ? d / mx : 0, mx];
  }
  function hsvToRgb(h, s, v) {
    const f = (n) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
    return [f(5) * 255, f(3) * 255, f(1) * 255];
  }
  function openColorPicker(owner, value, onInput, onDone) {
    const orig = parseHex(value) || "#4f8cff";
    let hsv = rgbToHsv(...hexToRgb(orig)), cur = orig, ok = false;
    let mode = store("cpMode") === "rgb" ? "rgb" : "hex";
    const box = document.createElement("div");
    box.className = "cp-pop";
    box.innerHTML = `<div class="cp-prev"><button type="button" class="cp-old" title="원래 색으로"></button><span class="cp-new"></span></div>
      <div class="cp-sv"><i class="cp-knob"></i></div>
      <div class="cp-hue"><i class="cp-hknob"></i></div>
      <div class="cp-row"><div class="cp-fields"></div><button type="button" class="cp-mode" title="입력 방식 바꾸기"></button><button type="button" class="cp-copy" title="색 코드 복사">⧉</button>${window.EyeDropper ? '<button type="button" class="cp-eye" title="화면에서 색 집기">🎯</button>' : ""}</div>
      <div class="cp-lbl">추천 색</div><div class="cp-sw cp-presets"></div>
      <div class="cp-recent-wrap"><div class="cp-lbl">최근 쓴 색</div><div class="cp-sw cp-recent"></div></div>
      <div class="cp-foot"><button type="button" class="btn-ghost small cp-cancel">취소</button><button type="button" class="btn-primary small cp-ok">확인</button></div>`;
    const sv = box.querySelector(".cp-sv"), hue = box.querySelector(".cp-hue"), fields = box.querySelector(".cp-fields");
    box.querySelector(".cp-old").style.background = orig;
    const paint = (from) => {
      cur = rgbToHex(...hsvToRgb(...hsv));
      sv.style.setProperty("--h", hsv[0]);
      box.querySelector(".cp-knob").style.cssText = `left:${hsv[1] * 100}%;top:${(1 - hsv[2]) * 100}%;background:${cur}`;
      box.querySelector(".cp-hknob").style.left = (hsv[0] / 360) * 100 + "%";
      box.querySelector(".cp-new").style.background = cur;
      if (from !== "field") drawFields();
      onInput(cur);
    };
    const setHex = (h, from) => { const p = parseHex(h); if (!p) return false; const nh = rgbToHsv(...hexToRgb(p)); hsv = [nh[1] ? nh[0] : hsv[0], nh[1], nh[2]]; paint(from); return true; };
    function drawFields() {
      box.querySelector(".cp-mode").textContent = mode === "hex" ? "RGB" : "HEX";
      if (mode === "hex") {
        fields.innerHTML = '<label class="cp-f cp-hex"><span>#</span><input maxlength="7" spellcheck="false" autocomplete="off"></label>';
        const inp = fields.querySelector("input");
        inp.value = cur.slice(1).toUpperCase();
        inp.oninput = () => { const okv = setHex(inp.value, "field"); inp.parentElement.classList.toggle("bad", !okv && inp.value.trim().length > 0); };
        inp.onblur = () => { inp.parentElement.classList.remove("bad"); inp.value = cur.slice(1).toUpperCase(); };
        inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); if (setHex(inp.value)) finish(true); } };
      } else {
        const rgb = hexToRgb(cur);
        fields.innerHTML = ["R", "G", "B"].map((c, i) => `<label class="cp-f"><input inputmode="numeric" maxlength="3" value="${rgb[i]}"><span>${c}</span></label>`).join("");
        const ins = [...fields.querySelectorAll("input")];
        const read = () => ins.map((x) => Number(x.value));
        ins.forEach((inp) => {
          inp.oninput = () => { const v = read(); const good = v.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) && inp.value !== ""; inp.parentElement.classList.toggle("bad", !good); if (good) setHex(rgbToHex(...v), "field"); };
          inp.onblur = () => { inp.parentElement.classList.remove("bad"); drawFields(); };
          inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); finish(true); } };
        });
      }
    }
    const drag = (el, fn) => el.addEventListener("pointerdown", (e) => {
      e.preventDefault(); el.setPointerCapture(e.pointerId);
      const move = (ev) => { const r = el.getBoundingClientRect(); fn(clamp((ev.clientX - r.left) / r.width, 0, 1), clamp((ev.clientY - r.top) / r.height, 0, 1)); };
      move(e);
      el.onpointermove = move;
      el.onpointerup = () => { el.onpointermove = null; };
    });
    drag(sv, (x, y) => { hsv = [hsv[0], x, 1 - y]; paint(); });
    drag(hue, (x) => { hsv = [x * 360, hsv[1], hsv[2]]; paint(); });
    const swatches = (el, list) => list.forEach((c) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "cp-s"; b.style.background = c; b.title = c.toUpperCase();
      b.onclick = () => setHex(c);
      b.ondblclick = () => { setHex(c); finish(true); };
      el.appendChild(b);
    });
    swatches(box.querySelector(".cp-presets"), CP_PRESETS);
    const recent = (store("cpRecent") || []).filter((c) => parseHex(c));
    if (recent.length) swatches(box.querySelector(".cp-recent"), recent);
    else box.querySelector(".cp-recent-wrap").remove();
    box.querySelector(".cp-old").onclick = () => setHex(orig);
    box.querySelector(".cp-mode").onclick = () => { mode = mode === "hex" ? "rgb" : "hex"; store("cpMode", mode); drawFields(); };
    box.querySelector(".cp-copy").onclick = () => { navigator.clipboard && navigator.clipboard.writeText(cur.toUpperCase()).then(() => toast(`${cur.toUpperCase()} 복사했어요`)).catch(() => {}); };
    const eye = box.querySelector(".cp-eye");
    if (eye) eye.onclick = async () => { try { const r = await new window.EyeDropper().open(); setHex(r.sRGBHex); } catch { /* cancelled */ } };
    function finish(keep) { ok = keep; closePopup(); }
    box.querySelector(".cp-cancel").onclick = () => finish(false);
    box.querySelector(".cp-ok").onclick = () => finish(true);
    box._onClose = () => {
      if (!ok) { onInput(orig); if (onDone) onDone(orig, false); return; }
      if (cur !== orig) store("cpRecent", [cur, ...(store("cpRecent") || []).filter((c) => c !== cur)].slice(0, 8));
      if (onDone) onDone(cur, true);
    };
    showPopup(box, owner);
    paint();
  }
  // a small color button that opens the picker (live preview while picking; Esc / outside click puts the old color back)
  function colorButton(value, onChange, cls = "cat-color") {
    const b = document.createElement("button");
    b.type = "button"; b.className = cls + " cp-btn"; b.title = "색 바꾸기";
    b.style.setProperty("--c", value);
    b.onclick = (e) => {
      e.preventDefault();
      let v = b.style.getPropertyValue("--c") || value;
      openColorPicker(b, v, (c) => b.style.setProperty("--c", c), (c, ok) => { if (ok) onChange(c); });
    };
    return b;
  }
  const CARD_TYPES = { check: "체크", credit: "신용", cash: "현금" };
  // one editor for every "name + color, soft-delete" list (to-do categories, cards, expense categories, affiliations)
  function listEditor(title, list, { extra, note, placeholder, sec: key, hardDelete }) {
    const sec = document.createElement("section");
    sec.className = "set-sec";
    if (key) sec.dataset.sec = key;
    const active = list.filter((c) => !c.deleted), gone = list.filter((c) => c.deleted);
    sec.innerHTML = `<div class="set-sec-title">${title}</div>${note ? `<p class="set-note">${note}</p>` : ""}<ul class="cat-list${extra ? " has-extra" : ""}"></ul>
      <form class="cat-add"><input class="input" placeholder="${placeholder}" maxlength="20"><button class="btn-primary small">추가</button></form>
      ${gone.length ? '<div class="set-sec-title gone-title">삭제한 항목 <span class="muted">· 기존 기록에는 그대로 남아 있어요</span></div><ul class="cat-list gone"></ul>' : ""}`;
    const [ul, goneUl] = sec.querySelectorAll(".cat-list");
    active.forEach((c) => {
      const li = document.createElement("li");
      li.innerHTML = `<input class="input cat-name" maxlength="20"><span class="cat-extra"></span><button type="button" class="btn-ghost small cat-del">삭제</button>`;
      li.prepend(colorButton(c.color, (v) => { c.color = v; persist("settings"); }));
      const nm = li.querySelector(".cat-name");
      nm.value = c.name;
      nm.onchange = () => { const v = nm.value.trim(); if (v) { c.name = v; persist("settings"); } else nm.value = c.name; };
      const del = li.querySelector(".cat-del");
      del.onclick = () => armDelete(del, () => {
        if (hardDelete) hardDelete(c); else c.deleted = true;
        persist("settings"); renderSettings();
      });
      if (extra) extra(c, li.querySelector(".cat-extra")); // empty slot otherwise, so every list shares one column layout
      ul.appendChild(li);
    });
    if (!active.length) ul.innerHTML = '<li class="muted">항목이 없어요</li>';
    gone.forEach((c) => {
      const li = document.createElement("li");
      li.innerHTML = `<span class="cat-swatch" style="--c:${c.color}"></span><span class="cat-gone-name"></span><span></span><button type="button" class="btn-ghost small cat-restore">되살리기</button>`;
      li.querySelector(".cat-gone-name").textContent = c.name;
      li.querySelector(".cat-restore").onclick = () => { c.deleted = false; persist("settings"); renderSettings(); };
      goneUl.appendChild(li);
    });
    // the add row has the same colour button as the rows above, so its name box lines up with theirs
    const freeColor = () => { const used = new Set(list.map((c) => c.color)); return PROJ_COLORS.find((x) => !used.has(x)) || PROJ_COLORS[list.length % PROJ_COLORS.length]; };
    let newColor = freeColor();
    sec.querySelector(".cat-add").prepend(colorButton(newColor, (v) => { newColor = v; }));
    sec.querySelector(".cat-add").onsubmit = (e) => {
      e.preventDefault();
      const input = e.target.querySelector("input");
      const name = input.value.trim();
      if (!name) return;
      const dup = list.find((c) => c.name === name);
      if (dup) dup.deleted = false;
      else {
        const item = { id: uid(), name, color: newColor, deleted: false };
        if (list === local.settings.cards) item.type = "check";
        list.push(item);
      }
      persist("settings"); renderSettings();
      const again = $("settingsOverlay").querySelector(`[data-sec="${key}"] .cat-add input`);
      if (again) again.focus();
    };
    return sec;
  }
  // one settings row: name + description on the left, the control on the right
  function setRow(name, desc, control, cls = "") {
    const row = document.createElement("div");
    row.className = "set-row " + cls;
    row.innerHTML = `<div class="sr-text"><div class="sr-name"></div>${desc ? '<div class="sr-desc"></div>' : ""}</div><div class="sr-ctl"></div>`;
    row.querySelector(".sr-name").textContent = name;
    if (desc) row.querySelector(".sr-desc").textContent = desc;
    if (control) row.querySelector(".sr-ctl").appendChild(control);
    return row;
  }
  function setGroup(key, title, rows) {
    const sec = document.createElement("section");
    sec.className = "set-sec";
    if (key) sec.dataset.sec = key;
    if (title) sec.innerHTML = `<div class="set-sec-title">${title}</div>`;
    const box = document.createElement("div");
    box.className = "set-rows";
    rows.forEach((r) => box.appendChild(r));
    sec.appendChild(box);
    return sec;
  }
  const btn = (label, cls, onclick) => { const b = document.createElement("button"); b.type = "button"; b.className = cls; b.textContent = label; b.onclick = onclick; return b; };
  // the sections of one category
  function settingsSections(cat) {
    const out = [];
    if (cat === "look") {
      const row = document.createElement("div");
      row.className = "accent-row";
      const cur = (store("accent") || DEFAULT_ACCENT).toLowerCase();
      ACCENTS.forEach((c) => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "accent-sw" + (c === cur ? " sel" : ""); b.style.setProperty("--c", c); b.title = c;
        b.onclick = () => { setAccent(c); renderSettings(); };
        row.appendChild(b);
      });
      const custom = document.createElement("button");
      custom.type = "button";
      custom.className = "accent-custom" + (!ACCENTS.includes(cur) ? " sel" : "");
      custom.title = "직접 고르기 (#HEX · RGB)";
      custom.innerHTML = `<i class="ac-sw" style="background:${cur}"></i><span>직접</span>`;
      custom.onclick = () => openColorPicker(custom, cur, (c) => { document.documentElement.style.setProperty("--accent-user", c); custom.querySelector(".ac-sw").style.background = c; }, (c) => { setAccent(c); renderSettings(); });
      row.appendChild(custom);
      row.appendChild(btn("기본값으로", "link-btn", () => { setAccent(null); renderSettings(); }));
      const theme = document.createElement("span");
      theme.className = "segmented";
      const curT = document.documentElement.dataset.theme;
      [["light", "☀ 라이트"], ["dark", "🌙 다크"]].forEach(([k, l]) => theme.appendChild(Object.assign(btn(l, k === curT ? "active" : "", () => { applyTheme(k); renderSettings(); }), {})));
      out.push(setGroup("accent", "", [
        setRow("강조 색", "버튼, 선택한 날짜, 진행률 등에 쓰이는 색이에요.", null, "stack"),
        setRow("화면 모드", matchMedia("(max-width: 760px)").matches ? "" : "상단의 ◐ 버튼으로도 바꿀 수 있어요.", theme),
      ]));
      const mv = document.createElement("span");
      mv.className = "segmented";
      const phoneSet = matchMedia("(max-width: 760px)").matches;
      [["on", "항상 켜기"], ["system", phoneSet ? "기기 설정 따르기" : "Windows 설정 따르기"], ["off", "끄기"]].forEach(([k, l]) =>
        mv.appendChild(btn(l, k === motionMode() ? "active" : "", () => { store("motion", k); applyMotion(); renderSettings(); })));
      const vtOk = !!document.startViewTransition;
      out.push(setGroup("motion", "", [
        setRow("움직임 효과", phoneSet
          ? "화면이 바뀔 때 부드럽게 움직이는 효과예요. ‘기기 설정 따르기’는 휴대폰에서 애니메이션을 줄여 두었으면 함께 꺼요."
          : vtOk
          ? "프로젝트 카드 ↔ 탭이 부드럽게 바뀌는 효과예요. ‘Windows 설정 따르기’는 Windows의 애니메이션 효과가 꺼져 있으면 함께 꺼요."
          : "⚠ 이 PC의 화면 엔진(Microsoft Edge WebView2)이 오래돼서 카드 전환 효과를 쓸 수 없어요. Windows 업데이트나 Microsoft Edge 업데이트 후 다시 열어 주세요.", mv),
      ]));
      out[0].querySelector(".set-row.stack").appendChild(row);
    }
    if (cat === "todo") {
      out.push(listEditor("할 일 카테고리", cats(), { placeholder: "새 카테고리 이름", sec: "todo", note: "지우면 고르는 목록에서만 빠지고, 이미 붙인 할 일에는 그대로 남아요." }));
    }
    if (cat === "project") {
      out.push(listEditor("프로젝트 소속", groups(), {
        placeholder: "새 소속 이름 (예: 대학원, 회사, 가족)", sec: "groups",
        note: "소속을 지우면 그 안의 프로젝트는 ‘소속 없음’으로 옮겨져요.",
        hardDelete: (g) => {
          local.projects.forEach((p) => { if (p.groupId === g.id) p.groupId = null; });
          local.settings.groups = groups().filter((x) => x !== g);
          if (groupFilter === g.id) { groupFilter = ""; store("grpFilter", ""); }
          persist("projects");
        },
      }));
    }
    if (cat === "routine") {
      const c = rtCfg(), r = c.r;
      const save = () => { persist("settings"); renderSettings(); renderSideRoutines(); if (tab === "journal") renderJournal(); };
      const ws = seg([["0", "일요일"], ["1", "월요일"]], String(c.weekStart), (k) => { r.weekStart = Number(k); save(); });
      const base = seg([["60", "60%"], ["70", "70%"], ["80", "80%"], ["90", "90%"], ["100", "100%"]], String(c.base), (k) => { r.base = Number(k); save(); });
      const sw = document.createElement("label");
      sw.className = "switch";
      sw.innerHTML = `<input type="checkbox"${c.side ? " checked" : ""}><span></span>`;
      sw.querySelector("input").onchange = (e) => { r.side = e.target.checked; save(); };
      out.push(setGroup("routine", "", [
        setRow("주 시작 요일", "루틴 표의 첫 칸과 ‘이번 주’ 달성률을 세는 기준이에요.", ws),
        setRow("달성률 기준선", "8주 그래프의 점선과 이번 주 막대의 눈금이에요. 넘으면 초록색으로 보여요.", base),
        setRow("사이드바에 ‘오늘 루틴’ 보이기", "왼쪽 「오늘」 위에 오늘 할 루틴이 칩으로 보이고, 누르면 바로 체크돼요.", sw),
      ]));
    }
    if (cat === "diary") {
      const cfg = diaryCfg(), s = cfg.s;
      const sec = document.createElement("section");
      sec.className = "set-sec"; sec.dataset.sec = "diary";
      // the layout is fixed (문장·감정 | 수면·컨디션 / 자유 메모): each box can only be turned off or renamed
      sec.innerHTML = '<div class="set-sec-title">일기 칸</div><p class="set-note">배치는 고정이에요. 끄면 화면에서만 숨겨지고, 써 둔 내용은 그대로 남아요. 이름을 비우면 원래 이름으로 돌아가요.</p><ul class="dsec-list"></ul>';
      const ul = sec.querySelector("ul");
      const save = () => { persist("settings"); renderSettings(); if (tab === "journal") renderJournal(); };
      const where = { line: "왼쪽 위", mood: "왼쪽 위", sleep: "오른쪽 위", free: "아래" };
      DIARY_SECS.forEach(([k]) => {
        const li = document.createElement("li");
        li.className = cfg.on(k) ? "" : "off";
        li.innerHTML = `<label class="switch small"><input type="checkbox"${cfg.on(k) ? " checked" : ""}><span></span></label><input class="input dsec-name" maxlength="20"><span class="dsec-where muted">${where[k]}</span>`;
        const nm = li.querySelector(".dsec-name");
        nm.value = cfg.name(k); nm.placeholder = cfg.base(k);
        nm.onchange = () => { const v = nm.value.trim(); if (!v || v === cfg.base(k)) delete s.names[k]; else s.names[k] = v; save(); };
        li.querySelector("input[type=checkbox]").onchange = (e) => { s.off = e.target.checked ? s.off.filter((x) => x !== k) : [...s.off, k]; save(); };
        ul.appendChild(li);
      });
      out.push(sec);
    }
    if (cat === "money") {
      // monthly budget for the ledger's progress bar (0 / empty = off)
      const wrap = document.createElement("div");
      wrap.className = "budget-row";
      wrap.innerHTML = '<input class="input budget-in" inputmode="numeric" placeholder="예: 500,000" maxlength="16"><span>원</span>';
      const bin = wrap.querySelector(".budget-in");
      bin.value = local.settings.budget ? Number(local.settings.budget).toLocaleString("ko-KR") : "";
      liveCommas(bin);
      bin.onchange = () => {
        const n = bin.value.trim() ? parseAmount(bin.value) : 0;
        if (n === null) { bin.value = local.settings.budget ? Number(local.settings.budget).toLocaleString("ko-KR") : ""; return toast("금액을 숫자로 적어 주세요", true); }
        local.settings.budget = n; persist("settings");
      };
      out.push(setGroup("budget", "", [setRow("한 달 예산", "가계부 오른쪽 위 카드의 예산 진행률에 쓰여요. 비워 두면 꺼져요.", wrap)]));
      out.push(listEditor("결제 수단", local.settings.cards, {
        placeholder: "새 결제 수단 (예: 토스 체크카드)", sec: "money",
        extra: (c, el) => {
          el.appendChild(dropdown({
            value: c.type || "check", cls: "small type-pick", title: "종류",
            options: Object.entries(CARD_TYPES).map(([k, v]) => ({ value: k, label: v })),
            onChange: (v) => { c.type = v; persist("settings"); },
          }));
        },
      }));
      out.push(listEditor("지출 분류", local.settings.expCats, { placeholder: "새 분류 이름", sec: "expcat" }));
    }
    if (cat === "calendar") {
      const email = demo ? "디자인 미리보기 (데모)" : $("accountEmail").textContent;
      const acc = document.createElement("span"); acc.className = "sr-value"; acc.textContent = email;
      const re = btn("다시 받기", "btn-ghost small", async () => {
        re.disabled = true; re.textContent = "받는 중…";
        try { EvCache.clear(); if (calendar) calendar.refetchEvents(); loadToday(); refresh(); toast("일정을 처음부터 다시 받았어요"); }
        finally { re.disabled = false; re.textContent = "다시 받기"; }
      });
      const out1 = btn("로그아웃", "btn-danger small", () => armDelete(out1, () => { closeSettings(); window.doLogout && window.doLogout(); }, "로그아웃"));
      out.push(setGroup("calendar", "", [
        setRow("구글 계정", "이 계정의 캘린더를 보고 고쳐요.", acc),
        setRow("일정 다시 받기", (matchMedia("(max-width: 760px)").matches ? "이 기기" : "이 컴퓨터") + "에 저장해 둔 일정(1년 전 – 2년 후)을 지우고 구글에서 새로 받아요.", re),
        setRow("로그아웃", "프로젝트 · 할 일 · 기록 · 지출은 데이터 폴더에 그대로 남아요.", out1),
      ]));
      // which Google calendars show (was the 「캘린더 n/n ▾」 menu in the calendar toolbar)
      const list = window.calListEl && window.calListEl();
      if (list) {
        const box = document.createElement("div"); box.className = "set-cal-list";
        box.appendChild(list);
        const r = setRow("보일 캘린더", "끈 캘린더의 일정은 캘린더 탭과 사이드바에서 숨겨져요.", box);
        r.classList.add("set-cal-row");
        out.push(setGroup("calendar", "", [r]));
      }
    }
    if (cat === "info") {
      const box = document.createElement("div"); box.className = "sr-folder";
      const path = document.createElement("span"); path.className = "sr-value sr-path"; path.textContent = "…";
      call("data_folder").then((p) => { path.textContent = p || "이 기기"; path.title = p || ""; }).catch(() => { path.textContent = "이 기기"; });
      const folder = btn("폴더 열기", "btn-ghost small", () => call("open_data_folder").catch((e) => toast(e.message, true)));
      const move = btn("다른 폴더로", "btn-ghost small", async () => {
        try {
          const p = await call("choose_data_folder");
          if (!p) return;
          toast("데이터 폴더를 바꿨어요. 다시 불러올게요");
          setTimeout(() => location.reload(), 900);
        } catch (e) { toast(e.message, true); }
      });
      const phoneInfo = matchMedia("(max-width: 760px)").matches;
      if (phoneInfo) box.append(path); else box.append(path, folder, move);
      const ver = document.createElement("span"); ver.className = "sr-value"; ver.textContent = "Scheduler · 2026.12";
      out.push(setGroup("info", "", [
        setRow("데이터 위치", phoneInfo
          ? "PC와 같은 OneDrive 폴더를 써요. 구글에는 올라가지 않아요."
          : "프로젝트·할 일·기록·지출·자산이 이 폴더에 저장돼요. OneDrive 폴더면 같은 계정의 PC들이 같은 데이터를 써요. 구글에는 올라가지 않아요.", box),
        setRow("앱 버전", "", ver),
      ]));
    }
    return out;
  }
  function buildSettingsShell() {
    const ov = $("settingsOverlay");
    ov.innerHTML = `<div class="modal settings set2" role="dialog" aria-label="설정">
      <aside class="set-nav"><div class="set-nav-title">설정</div><input class="input set-search" placeholder="🔍 설정 검색" maxlength="30"><nav class="set-cats"></nav></aside>
      <div class="set-main"><div class="set-top"><div><h2 class="set-h"></h2><p class="set-desc"></p></div><button type="button" class="icon-btn set-close" aria-label="닫기" title="닫기 (Esc)">✕</button></div><div class="set-body"></div></div>
    </div>`;
    ov.querySelector(".set-close").onclick = closeSettings;
    const nav = ov.querySelector(".set-cats");
    // phone: the diary layout is fixed there, so 일기 has nothing to set
    const onPhone = matchMedia("(max-width: 760px)").matches;
    if (onPhone && setCat === "diary") setCat = "routine";
    SET_CATS.filter((c) => !(onPhone && c.id === "diary")).forEach((c) => {
      const b = document.createElement("button");
      b.type = "button"; b.dataset.cat = c.id;
      b.innerHTML = `<span class="sc-ico">${c.ico}</span><span>${c.name}</span>`;
      b.onclick = () => { setCat = c.id; store("setCat", c.id); setQuery = ""; ov.querySelector(".set-search").value = ""; renderSettings(true); };
      nav.appendChild(b);
    });
    const ink = document.createElement("i");
    ink.className = "set-ink";
    nav.appendChild(ink);
    const q = ov.querySelector(".set-search");
    q.oninput = () => { setQuery = q.value.trim(); renderSettings(true); };
    renderSettings(true);
    // first placement without the slide
    ink.classList.add("no-anim");
    setInk();
    requestAnimationFrame(() => requestAnimationFrame(() => ink.classList.remove("no-anim")));
  }
  // the tab indicator: slides under the chosen category (phone)
  function setInk() {
    const ov = $("settingsOverlay");
    const nav = ov && ov.querySelector(".set-cats"), ink = nav && nav.querySelector(".set-ink");
    if (!ink) return;
    const b = nav.querySelector("button.active");
    if (!b) { ink.style.opacity = "0"; return; }
    ink.style.opacity = "";
    ink.style.transform = `translateX(${b.offsetLeft}px)`;
    ink.style.width = b.offsetWidth + "px";
    const sc = nav.parentElement;
    if (sc && sc.scrollWidth > sc.clientWidth) {
      const to = b.offsetLeft + nav.offsetLeft - (sc.clientWidth - b.offsetWidth) / 2;
      sc.scrollTo({ left: Math.max(0, to), behavior: ink.classList.contains("no-anim") ? "auto" : "smooth" });
    }
  }
  // redraws the right side (keeps its scroll position unless the category changed)
  function renderSettings(top = false) {
    const ov = $("settingsOverlay");
    if (!ov || !ov.querySelector(".set2")) return;
    closeMenu();
    const body = ov.querySelector(".set-body");
    const keep = top === true ? 0 : body.scrollTop;
    ov.querySelectorAll(".set-cats button").forEach((b) => b.classList.toggle("active", !setQuery && b.dataset.cat === setCat));
    setInk();
    body.innerHTML = "";
    if (setQuery) {
      ov.querySelector(".set-h").textContent = "검색 결과";
      ov.querySelector(".set-desc").textContent = `‘${setQuery}’이(가) 들어간 설정`;
      const ql = setQuery.toLowerCase();
      let found = 0;
      SET_CATS.forEach((c) => {
        const secs = settingsSections(c.id).filter((s) => {
          const text = (c.name + " " + s.textContent + " " + [...s.querySelectorAll("input")].map((i) => i.value).join(" ")).toLowerCase();
          return text.includes(ql);
        });
        if (!secs.length) return;
        found += secs.length;
        body.insertAdjacentHTML("beforeend", `<div class="set-found">${c.ico} ${c.name}</div>`);
        secs.forEach((s) => body.appendChild(s));
      });
      if (!found) body.innerHTML = '<div class="muted set-none">찾는 설정이 없어요</div>';
    } else {
      const c = SET_CATS.find((x) => x.id === setCat) || SET_CATS[0];
      ov.querySelector(".set-h").textContent = c.name;
      ov.querySelector(".set-desc").textContent = c.desc;
      settingsSections(c.id).forEach((s) => body.appendChild(s));
    }
    body.scrollTop = keep;
  }

  const openTodoMemo = (t) => openMemo("todo", t);
  function todoRow(t, showProject, inB) {
    const li = document.createElement("li");
    li.className = "todo" + (t.done ? " done" : "") + (t.done && t.fail ? " fail" : "") + (selTodo === t.id ? " sel" : "");
    li.dataset.id = t.id;
    const p = projById(t.projectId);
    li.innerHTML = `<button type="button" class="tcheck" title="${markTitle(t)}"></button><input class="ttitle" maxlength="200">`;
    li.querySelector(".ttitle").value = t.title;
    if (t.category || cats().some((c) => !c.deleted)) li.insertBefore(catSelect(t.category, (v) => { t.category = v || null; persist("todos"); }, "tag"), li.querySelector(".ttitle"));
    // fixed-width columns on the right: [project] [due] [memo] — an empty slot keeps the others in line
    const slot = document.createElement("span");
    slot.className = "tchip-slot";
    if (showProject && p) {
      const chip = document.createElement("button");
      chip.type = "button"; chip.className = "chip"; chip.style.setProperty("--c", p.color);
      chip.textContent = p.name; chip.title = `${p.name} · 프로젝트로 이동`;
      chip.onclick = () => openProject(p.id);
      slot.appendChild(chip);
    } else if (showProject && !t.done) {
      // a general to-do can be moved into a project later
      slot.appendChild(projMover(t, (v) => { t.projectId = v; persist("todos"); renderProjectsPage(); renderSide(); }));
    }
    li.appendChild(slot);
    if (!inB && !t.done) {
      // 묶음 ▾: put this to-do into a bundle of the same project
      const bs = bundles().filter((b) => !b.deleted && bundlePid(b) === (projById(t.projectId) ? t.projectId : null));
      if (bs.length) li.insertBefore(dropdown({ value: "", cls: "small tb-pick", title: "묶음에 넣기",
        options: [{ value: "", label: "묶음 없음", short: "묶음" }, ...bs.map((b) => ({ value: b.id, label: b.name }))],
        onChange: (v) => { const b = bundleById(v); if (b) joinBundle(t, b); } }), slot);
    }
    const dc = dueChip(t.due, t.done, (v, tm, te) => setTodo(t, { due: v, time: tm || null, endTime: te || null }), "마감일", { time: t.time, end: t.endTime });
    if (t.repeat && !t.done) {
      // ↻ in front of the date: a repeating to-do (its next one appears when it's checked)
      const rp = document.createElement("i");
      rp.className = "dc-rep"; rp.textContent = "↻";
      const ico = dc.querySelector(".dc-ico");
      if (ico) ico.after(rp); else (dc.querySelector("span") || dc).prepend(rp);
      dc.title = repeatLabel(t.repeat) + " · 완료하면 다음 할 일이 생겨요\n" + (dc.title || "");
    }
    li.appendChild(dc);
    const memoBtn = document.createElement("button");
    memoBtn.type = "button";
    memoBtn.className = "tmemo" + (hasMemo(t) ? " has" : "");
    memoBtn.title = hasMemo(t) ? "메모 있음 · 열기" : "메모 열기"; memoBtn.textContent = "📝";
    li.draggable = true;
    li.addEventListener("dragstart", (e) => { if (e.target !== li) return; e.dataTransfer.setData("text/todo", t.id); e.dataTransfer.effectAllowed = "copy"; });
    memoBtn.onclick = (e) => { e.stopPropagation(); openTodoMemo(t); };
    li.appendChild(memoBtn);
    // ✎ 수정: the less-used actions (묶음에서 빼기 · 기록으로 바꾸기 …) wait in a small menu next to ✕
    const edit = document.createElement("button");
    edit.type = "button"; edit.className = "tedit"; edit.title = "수정"; edit.textContent = "✎";
    edit.onclick = (e) => {
      e.stopPropagation();
      rowMenu(edit, [
        { label: "제목 고치기", fn: () => { const ti = li.querySelector(".ttitle"); ti.focus(); ti.setSelectionRange(ti.value.length, ti.value.length); } },
        { label: "날짜·시간 바꾸기", fn: () => li.querySelector(".due-chip").click() },
        typeof openTodoEditor === "function" && { label: t.repeat ? "반복 바꾸기" : "반복 설정", fn: () => openTodoEditor(t) },
        inB && { label: "묶음에서 빼기", fn: () => leaveBundle(t) },
        ...stepMoves(t),
        { label: "기록으로 바꾸기", fn: () => convertWithUndo("todo", t) },
      ].filter(Boolean));
    };
    li.appendChild(edit);
    // clicking the empty part of the row also opens the memo
    li.addEventListener("click", (e) => { if (e.target === li) openTodoMemo(t); });
    const del = document.createElement("button");
    del.type = "button"; del.className = "tdel"; del.title = "삭제"; del.textContent = "✕";
    del.onclick = () => {
      local.todos = local.todos.filter((x) => x !== t);
      if (memoOpen && memoOpen.item === t) closeMemo();
      persist("todos"); renderProjectsPage(); renderSide();
      toast("할 일을 삭제했어요");
    };
    li.appendChild(del);
    li.querySelector(".tcheck").onclick = () => setTodo(t, nextMark(t));
    const ti = li.querySelector(".ttitle");
    ti.onkeydown = (e) => { if (e.key === "Enter") ti.blur(); if (e.key === "Escape") { ti.value = t.title; ti.blur(); } };
    ti.onchange = () => { const v = ti.value.trim(); if (v) { t.title = v; persist("todos"); } else ti.value = t.title; };
    return li;
  }
  // choices: projects the new to-do may go to (overview of a project with sub-projects)
  function addForm(fixedProjectId, choices, steps) {
    const form = document.createElement("form");
    form.className = "todo-add";
    form.innerHTML = '<span class="plus">＋</span><input class="ta-input" placeholder="할 일 추가하고 Enter" maxlength="200">';
    // the draft (text, due, project) survives re-renders of the page
    const dkey = String(fixedProjectId) + "|" + (allView ? "all" : selProject);
    if (taDraft.key !== dkey) taDraft = { key: dkey, text: "", due: "", projectId: undefined, focus: false, sel: 0 };
    let due = taDraft.due, dTime = taDraft.time || null, dEnd = taDraft.end || null;
    let projectId = taDraft.projectId !== undefined ? taDraft.projectId : fixedProjectId === undefined ? null : fixedProjectId;
    const input = form.querySelector(".ta-input");
    input.value = taDraft.text;
    input.oninput = () => { taDraft.text = input.value; taDraft.sel = input.selectionStart; };
    input.onfocus = () => { taDraft.focus = true; logDraft.focus = false; };
    input.onblur = () => setTimeout(() => { if (input.isConnected) taDraft.focus = false; }, 0);
    input.onkeyup = input.onclick = () => { taDraft.sel = input.selectionStart; };
    if (taDraft.focus) requestAnimationFrame(() => { if (!input.isConnected) return; input.focus(); input.setSelectionRange(taDraft.sel, taDraft.sel); });
    const back = () => requestAnimationFrame(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); });
    if (lastCat && !(catById(lastCat) && !catById(lastCat).deleted)) lastCat = "";
    form.insertBefore(catSelect(lastCat, (v) => { lastCat = v; back(); }), input);
    // [project] [due] in the same columns as the rows below
    if (choices && choices.length > 1) {
      form.appendChild(dropdown({
        value: projectId, cls: "small proj-pick", title: "어느 프로젝트에 넣을까요?",
        options: choices.map((x, i) => ({ value: x.id, label: i ? x.name : `${x.name} (전체)`, short: x.name, color: x.color, indent: i ? 1 : 0 })),
        onChange: (v) => { projectId = v; taDraft.projectId = v; back(); },
      }));
    }
    if (fixedProjectId === undefined) {
      // 할 일 화면: the project picked here also filters the list below ("*" = every project)
      if (!itProjOk()) { itProj = "*"; store("itProj", "*"); }
      projectId = itProj === "*" ? null : itProj || null;
      const opts = [{ value: "*", label: "전체", short: "전체 프로젝트" }, { value: "", label: "프로젝트 없음", short: "프로젝트 없음" }];
      const walk = (pid, depth) => childrenOf(pid).forEach((x) => {
        opts.push({ value: x.id, label: x.name, color: x.color, indent: depth });
        walk(x.id, depth + 1);
      });
      walk(null, 0);
      form.appendChild(dropdown({ value: itProj, options: opts, cls: "small proj-pick", title: "프로젝트 (고르면 그 프로젝트 할 일만 보여요)", onChange: (v) => {
        itProj = v; store("itProj", v);
        if (v && v !== "*") { itScope = "all"; store("itScope", "all"); } // a project's to-dos only show with 프로젝트 포함
        projectId = v === "*" ? null : v || null; taDraft.projectId = projectId;
        renderProjectsPage(); renderSide();
      } }));
    }
    // 단계 ▾: which step of the project this to-do belongs to (the current one by default)
    let msId = null;
    if (steps && steps.length) {
      const cur = steps.find((m) => !m.done);
      msId = taDraft.msId !== undefined && steps.some((m) => m.id === taDraft.msId) ? taDraft.msId : cur ? cur.id : null;
      form.appendChild(dropdown({
        value: msId || "", cls: "small ms-pick", title: "단계",
        options: [{ value: "", label: "단계 없음", short: "단계" }, ...steps.map((m) => ({ value: m.id, label: `${m.done ? "✓ " : ""}${m.title}${m.date ? ` · ${md(m.date)}` : ""}`, short: m.title }))],
        onChange: (v) => { msId = v || null; taDraft.msId = msId; back(); },
      }));
    }
    const chipHolder = document.createElement("span");
    chipHolder.className = "ta-due";
    const drawChip = () => {
      chipHolder.innerHTML = "";
      chipHolder.appendChild(dueChip(due, false, (v, tm, te) => { due = v; dTime = tm; dEnd = te; Object.assign(taDraft, { due: v, time: tm, end: te }); drawChip(); back(); }, "마감일", { time: dTime, end: dEnd }));
    };
    drawChip();
    form.appendChild(chipHolder);
    // Tab cycles inside the row: input → category → project → due → input
    form.addEventListener("keydown", (e) => {
      if (e.key !== "Tab" || e.isComposing) return;
      const items = [input, form.querySelector(".cat-pick"), ...form.querySelectorAll(".proj-pick"), chipHolder.querySelector(".due-chip")].filter(Boolean);
      const i = items.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
    });
    form.onsubmit = (e) => {
      e.preventDefault();
      const title = input.value.trim();
      if (!title) return;
      local.todos.push({ id: uid(), title, done: false, doneAt: null, due, time: due ? dTime : null, endTime: due ? dEnd : null, projectId, category: lastCat || null, msId: msId || null, created: new Date().toISOString() });
      taDraft = { key: dkey, text: "", due: "", time: null, end: null, projectId: taDraft.projectId, msId: taDraft.msId, focus: true, sel: 0 };
      persist("todos");
      logDraft.focus = false;
      renderProjectsPage(); renderSide();
      const again = document.querySelector("#page-projects .todo-add:not(.log-add) .ta-input");
      if (again) again.focus();
    };
    return form;
  }
  /* ---------- to-do bundles (묶음): project → sub-project → bundle → to-dos, e.g. one experiment batch ---------- */
  // kept in settings.bundles ({ id, name, projectId }); a to-do points at its bundle with groupId and keeps its place with gOrder
  const bundles = () => (local.settings.bundles || (local.settings.bundles = []));
  const bundleById = (id) => (id && bundles().find((b) => b.id === id && !b.deleted)) || null;
  const bundlePid = (b) => (b.projectId && projById(b.projectId) ? b.projectId : null);
  // a bundle's to-dos always stack by due date (and time); no date goes last; the same day keeps the order they were put in
  const bundleItems = (b) => local.todos.filter((t) => t.groupId === b.id).sort((a, c) => (a.due || "9999").localeCompare(c.due || "9999") || (a.time || "99").localeCompare(c.time || "99") || (a.gOrder || 0) - (c.gOrder || 0) || (a.created || "").localeCompare(c.created || ""));
  // bundles stack by their nearest open due date; finished bundles go last
  const bundleNext = (b) => { const open = bundleItems(b).filter((t) => !t.done); return open.length ? (open.find((t) => t.due) || {}).due || "9998" : "9999"; };
  const inBundle = (t) => !!bundleById(t.groupId);
  let tbShow = null; // while set, a bundle lists only the to-dos it accepts (the 할 일 화면's tag filter)
  let tbFocus = null, tbAddFocus = null; // the bundle whose name / add box takes the cursor after the next render
  let tbFold = (() => { const v = store("tbFold"); return v && typeof v === "object" ? v : {}; })();
  function newBundle(projectId) {
    const b = { id: uid(), name: "새 묶음", projectId: projectId || null, created: new Date().toISOString() };
    bundles().push(b);
    tbFocus = b.id; tbFold[b.id] = false; store("tbFold", tbFold);
    persist("settings"); renderProjectsPage();
  }
  // puts a to-do into a bundle (before another row of it, or at the end); it follows the bundle's project
  function joinBundle(t, b, before) {
    const list = bundleItems(b).filter((x) => x !== t);
    const i = before && before !== t ? list.indexOf(before) : -1;
    list.splice(i < 0 ? list.length : i, 0, t);
    t.groupId = b.id; t.projectId = bundlePid(b);
    // the bundle stacks by due date (earliest first, no date last); same date keeps the order it had
    const dueKey = (x) => x.due || "9999-99-99";
    list.map((x, n) => [x, n]).sort((a, c) => dueKey(a[0]).localeCompare(dueKey(c[0])) || a[1] - c[1])
      .forEach(([x], n) => { x.gOrder = n; });
    persist("todos"); renderProjectsPage(); renderSide();
  }
  function leaveBundle(t) { t.groupId = null; persist("todos"); renderProjectsPage(); }
  // inside a project there is one way to group to-dos: 단계. A bundle that sits in a project becomes a step without a date
  // (the id comes from the bundle, so two devices doing this at once end up with the same step)
  function migrateBundles() {
    const list = bundles().filter((b) => !b.deleted && bundlePid(b));
    if (!list.length) return;
    list.forEach((b) => {
      const p = projById(b.projectId), mid = "b_" + b.id, items = local.todos.filter((t) => t.groupId === b.id);
      p.milestones = p.milestones || [];
      if (!p.milestones.some((m) => m.id === mid)) p.milestones.push({ id: mid, title: b.name, date: "", done: items.length > 0 && items.every((t) => t.done) });
      items.forEach((t) => { t.groupId = null; t.msId = mid; });
      b.deleted = true;
    });
    persist("projects"); persist("todos"); persist("settings");
  }
  function setStep(t, id) { if ((t.msId || null) === (id || null)) return; t.msId = id || null; persist("todos"); renderProjectsPage(); }
  // ✎ menu: move a project to-do to another step of its project
  const stepMoves = (t) => {
    const p = projById(t.projectId), steps = p && !t.done ? msList(p) : [];
    return [...steps.filter((m) => m.id !== t.msId).map((m) => ({ label: `→ ‘${m.title}’ 단계로`, fn: () => setStep(t, m.id) })),
      ...(steps.some((m) => m.id === t.msId) ? [{ label: "단계에서 빼기", fn: () => setStep(t, null) }] : [])];
  };
  // PC: drop a to-do on a step (its group in the list, or its dot in the strip) to move it there
  function stepDrop(el, id) {
    el.addEventListener("dragover", (e) => { if (![...e.dataTransfer.types].includes("text/todo")) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; el.classList.add("drop"); });
    el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove("drop"); });
    el.addEventListener("drop", (e) => {
      const t = todoById(e.dataTransfer.getData("text/todo"));
      el.classList.remove("drop");
      if (!t) return;
      e.preventDefault(); e.stopPropagation();
      setStep(t, id);
    });
  }
  function bundleBtn(projectId) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "link-btn tb-new"; b.textContent = "＋ 묶음"; b.title = "할 일 여러 개를 하나로 묶기 (예: 실험 한 배치)";
    b.onclick = () => newBundle(projectId);
    return b;
  }
  function bundleBlock(b, showProject) {
    const items = bundleItems(b), done = items.filter((t) => t.done).length, all = items.length > 0 && done === items.length;
    const folded = b.id in tbFold ? !!tbFold[b.id] : all;
    const next = items.filter((t) => !t.done && t.due).sort(byDue)[0];
    const sec = document.createElement("section");
    sec.className = "tbundle" + (folded ? " folded" : "") + (all ? " all-done" : "");
    sec.dataset.id = b.id;
    const head = document.createElement("div");
    head.className = "tb-head";
    head.innerHTML = `<button type="button" class="tb-fold" title="${folded ? "펼치기" : "접기"}">${folded ? "▸" : "▾"}</button><input class="tb-name" maxlength="40" title="묶음 이름">
      <span class="tb-count">${all ? "✓ " : ""}${done}/${items.length}</span><span class="tb-bar"><i style="width:${items.length ? Math.round((done / items.length) * 100) : 0}%"></i></span>
      <span class="tb-due">${next ? md(next.due) : ""}</span>`;
    const nm = head.querySelector(".tb-name");
    nm.value = b.name;
    nm.onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) nm.blur(); if (e.key === "Escape") { nm.value = b.name; nm.blur(); } };
    nm.onchange = () => { const v = nm.value.trim(); if (v && v !== b.name) { b.name = v; persist("settings"); renderProjectsPage(); } else nm.value = b.name; };
    if (tbFocus === b.id) { tbFocus = null; requestAnimationFrame(() => { if (nm.isConnected) { nm.focus(); nm.select(); } }); }
    const fold = () => { tbFold[b.id] = !folded; store("tbFold", tbFold); renderProjectsPage(); };
    head.querySelector(".tb-fold").onclick = fold;
    head.onclick = (e) => { if (e.target === head || e.target.matches(".tb-count, .tb-bar, .tb-bar i, .tb-due")) fold(); };
    if (showProject) {
      // moving the bundle to another project takes its to-dos along
      const opts = [{ value: "", label: "프로젝트 없음", short: "프로젝트" }];
      const walk = (pid, depth) => childrenOf(pid).forEach((x) => { opts.push({ value: x.id, label: x.name, color: x.color, indent: depth }); walk(x.id, depth + 1); });
      walk(null, 0);
      head.appendChild(dropdown({ value: bundlePid(b) || "", options: opts, cls: "small proj-pick tb-proj", title: "묶음을 넣을 프로젝트", onChange: (v) => {
        b.projectId = v || null; items.forEach((t) => { t.projectId = b.projectId; });
        persist("settings"); persist("todos"); renderProjectsPage(); renderSide();
      } }));
    }
    const del = document.createElement("button");
    del.type = "button"; del.className = "tdel tb-del"; del.title = "묶음 풀기 (할 일은 그대로 남아요)"; del.textContent = "✕";
    del.onclick = (e) => { e.stopPropagation(); armDelete(del, () => {
      b.deleted = true; items.forEach((t) => { t.groupId = null; });
      persist("settings"); persist("todos"); renderProjectsPage();
      toast("묶음을 풀었어요 · 할 일은 그대로 있어요");
    }, "풀기"); };
    head.appendChild(del);
    sec.appendChild(head);
    if (!folded) {
      const ul = document.createElement("ul");
      ul.className = "todos tb-items";
      (tbShow ? items.filter(tbShow) : items).forEach((t) => ul.appendChild(todoRow(t, false, true)));
      sec.appendChild(ul);
      const form = document.createElement("form");
      form.className = "tb-add";
      form.innerHTML = '<span class="plus">＋</span><input class="tb-input" placeholder="이 묶음에 할 일 추가하고 Enter" maxlength="200">';
      const inp = form.querySelector("input");
      form.onsubmit = (e) => {
        e.preventDefault();
        const title = inp.value.trim();
        if (!title) return;
        local.todos.push({ id: uid(), title, done: false, doneAt: null, due: "", time: null, endTime: null, projectId: bundlePid(b), category: null, msId: null, groupId: b.id, gOrder: items.length ? Math.max(...items.map((t) => t.gOrder || 0)) + 1 : 0, created: new Date().toISOString() });
        tbAddFocus = b.id;
        persist("todos"); renderProjectsPage(); renderSide();
      };
      if (tbAddFocus === b.id) { tbAddFocus = null; requestAnimationFrame(() => { if (inp.isConnected) inp.focus(); }); }
      sec.appendChild(form);
    }
    // PC: drop a to-do on the bundle to put it in (on a row = before that row)
    sec.addEventListener("dragover", (e) => { if (![...e.dataTransfer.types].includes("text/todo")) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; sec.classList.add("drop"); });
    sec.addEventListener("dragleave", (e) => { if (!sec.contains(e.relatedTarget)) sec.classList.remove("drop"); });
    sec.addEventListener("drop", (e) => {
      const t = todoById(e.dataTransfer.getData("text/todo"));
      sec.classList.remove("drop");
      if (!t) return;
      e.preventDefault(); e.stopPropagation();
      const row = e.target.closest && e.target.closest(".todo");
      joinBundle(t, b, row ? todoById(row.dataset.id) : null);
    });
    return sec;
  }
  // the bundles of a list, above its loose rows (inside a <ul> they sit in one <li>)
  function bundleArea(host, list, showProject) {
    if (!list.length) return;
    const box = document.createElement(host.tagName === "UL" ? "li" : "div");
    box.className = "tbundles";
    [...list].sort((a, c) => bundleNext(a).localeCompare(bundleNext(c)) || (a.created || "").localeCompare(c.created || "")).forEach((b) => box.appendChild(bundleBlock(b, showProject)));
    host.prepend(box);
  }
  function group(title, items, showProject, cls = "") {
    const sec = document.createElement("section");
    sec.className = "tgroup " + cls;
    sec.innerHTML = `<div class="tg-title">${title}<span>${items.length}</span></div><ul class="todos"></ul>`;
    const ul = sec.querySelector("ul");
    items.forEach((t) => ul.appendChild(todoRow(t, showProject)));
    markChips(ul);
    return sec;
  }
  // the add row's [project] [due] sit right above the rows' project / due columns
  function alignAdd(form, scope) {
    requestAnimationFrame(() => {
      const d = scope.querySelector(".todos .todo:not(.done) .due-chip"), fd = form.querySelector(".ta-due");
      if (!d || !fd) return;
      fd.style.marginRight = "0px";
      const pp = form.querySelector(".proj-pick"), slot = d.closest(".todo").querySelector(".tchip-slot");
      const diff = fd.getBoundingClientRect().right - d.getBoundingClientRect().right;
      fd.style.marginRight = Math.max(0, Math.round(diff)) + "px";
      if (pp && slot && slot.offsetWidth) fd.style.marginLeft = Math.max(0, Math.round(d.getBoundingClientRect().left - slot.getBoundingClientRect().right - 8)) + "px";
    });
  }
  // lists where some row shows a project chip keep the chip column for every row
  function markChips(ul) { ul.classList.toggle("has-chips", !!ul.querySelector(".tchip-slot .chip, .tchip-slot .tproj")); }
  // a list that scrolls inside its own box: the bottom edge fades while more is below
  function fadeScroll(el) {
    const upd = () => el.classList.toggle("more", el.scrollHeight - el.scrollTop - el.clientHeight > 4);
    el.addEventListener("scroll", upd, { passive: true });
    requestAnimationFrame(upd);
    return el;
  }
  // by date, then by time (timed first, earliest first), then by when it was written
  const byDue = (a, b) => (a.due || "9999").localeCompare(b.due || "9999") || (a.time || "99").localeCompare(b.time || "99") || (a.created || "").localeCompare(b.created || "");

  /* ---------- motion: "on" by default, even when Windows has its animation effects turned off ---------- */
  const reducedQ = matchMedia("(prefers-reduced-motion: reduce)");
  const motionMode = () => store("motion") || "on"; // on | system | off
  const calm = () => motionMode() === "off" || (motionMode() === "system" && reducedQ.matches);
  function applyMotion() { document.documentElement.classList.toggle("calm", calm()); }
  applyMotion();
  reducedQ.addEventListener("change", applyMotion);

  /* ---------- projects page ---------- */
  let allView = false; // "모든 할 일" sheet
  let projCal = null, projCalDate = null;
  const visibleProj = () => true; // done projects stay visible; progress % shows how far along they are
  const rootOf = (p) => { const a = ancestorsOf(p); return a.length ? a[0] : p; };
  const pctOf = (c) => (c.total ? Math.round((c.done / c.total) * 100) : 0);
  // inner = the project sheet and its index tabs stay put; only the content inside crossfades
  function smooth(update, inner = false) {
    if (!document.startViewTransition || calm()) return update();
    const html = document.documentElement;
    html.classList.toggle("vt-inner", inner);
    const vt = document.startViewTransition(update);
    vt.finished.finally(() => html.classList.remove("vt-inner"));
  }
  let stripRoot = null, stripPrev = null; // which project's sub-card strip is on screen (to animate it only when it first appears)
  // 프로젝트·할 일 tab = 📊 대시보드 | ☑ 할 일 · 기록 | 📁 프로젝트 (cards, then one project)
  let pjView = ["dash", "items", "proj"].includes(store("pjView")) ? store("pjView") : "dash";
  function setPjView(v) {
    smooth(() => { pjView = v; store("pjView", v); pjDay = null; memoOpen = null; selTodo = null; if (v === "proj") selProject = null; renderProjectsPage(); renderSide(); if (typeof renderMini === "function") renderMini(); });
  }
  function openProject(id) {
    const inner = pjView === "proj" && !!selProject;
    if (tab !== "projects") { pjView = "proj"; store("pjView", "proj"); selProject = id; return showTab("projects"); }
    smooth(() => { if (selProject !== id) closeMemo(); pjView = "proj"; store("pjView", "proj"); selProject = id; renderProjectsPage(); renderSide(); }, inner);
  }
  function goGrid() { smooth(() => { memoOpen = null; selTodo = null; pjView = "proj"; store("pjView", "proj"); selProject = null; renderProjectsPage(); renderSide(); }); }

  function renderProjectsPage() {
    memoPanel = null;
    if (tab !== "projects") return;
    migrateBundles(); // a bundle that arrived from an older phone / PC copy turns into a step too
    $("pjTools").innerHTML = "";
    if (selProject && !projById(selProject)) selProject = null;
    closeMenu();
    stripPrev = stripRoot; stripRoot = null;
    if (projCal) { projCal.destroy(); projCal = null; }
    document.querySelectorAll("#pjMode button").forEach((b) => b.classList.toggle("active", b.dataset.v === pjView));
    const detail = pjView === "proj" && !!selProject;
    const page = $("page-projects");
    page.classList.toggle("grid-mode", !detail);
    page.classList.toggle("fill", detail); // a project fills the screen: to-dos · records | calendar
    page.dataset.view = pjView;
    $("newProjectBtn").classList.toggle("hidden", pjView !== "proj");
    if (!detail) $("projMain").innerHTML = "";
    if (pjView === "dash") return renderDashView();
    if (pjView === "items") return renderItemsView();
    if (!detail) { layoutTools(); return pjLayout === "tl" && !matchMedia("(max-width: 760px)").matches ? renderTimeline() : renderProjGrid(); }
    renderIndexTabs();
    const p = projById(selProject);
    $("projMain").style.setProperty("--c", rootOf(p).color);
    renderProjectDetail(p);
  }
  function renderDashView() {
    const top = $("projTop");
    top.className = "pj-grid-wrap";
    top.innerHTML = "";
    top.appendChild(renderDash());
  }
  // ☑ 할 일 · 기록: general to-dos and records side by side (or one of them); "프로젝트 포함" shows every project's too
  let itScope = store("itScope") === "all" ? "all" : "general";
  let pjDay = null; // a day picked in the mini calendar: only that day's to-dos and memos
  function dueGroups(open) {
    const t0 = todayStr(), week = ymd(addDays(new Date(), 7));
    return [
      ["⚠️ 기한 지남", open.filter((t) => t.due && t.due < t0), "over"],
      ["오늘", open.filter((t) => t.due === t0), "today"],
      ["앞으로 7일", open.filter((t) => t.due && t.due > t0 && t.due <= week), ""],
      ["나중에", open.filter((t) => t.due && t.due > week), ""],
      ["기한 없음", open.filter((t) => !t.due), ""],
    ];
  }
  // grouping by project: each main project, then its sub-projects (↳), then "프로젝트 없음" · [key, titleHTML, items]
  let mcBy = store("mcBy") === "proj" ? "proj" : "date";
  function projGroups(list, pidOf) {
    const out = [];
    const take = (id) => list.filter((x) => (pidOf(x) || null) === id);
    const dot = (p) => `<i class="pg-dot" style="--c:${rootOf(p).color}"></i>`;
    childrenOf(null).forEach((r) => {
      [r, ...descendantsOf(r.id)].forEach((p) => {
        const items = take(p.id);
        if (items.length) out.push([p.id, `${dot(p)}${p.id === r.id ? "" : '<span class="pg-sub">↳</span>'}${esc(p.name)}`, items, p]);
      });
    });
    const known = new Set(local.projects.map((p) => p.id));
    const none = list.filter((x) => !pidOf(x) || !known.has(pidOf(x)));
    if (none.length) out.push(["none", "프로젝트 없음", none, null]);
    return out;
  }
  const pgFolded = new Set(store("pgFold") || []);
  function foldable(sec, key) {
    const t = sec.querySelector(".tg-title");
    sec.classList.toggle("folded", pgFolded.has(key));
    t.classList.add("fold-t");
    t.onclick = () => {
      pgFolded.has(key) ? pgFolded.delete(key) : pgFolded.add(key);
      store("pgFold", [...pgFolded]);
      sec.classList.toggle("folded", pgFolded.has(key));
    };
  }
  let memoQuery = "";
  const seg = (items, cur, set, title) => {
    const s = document.createElement("span");
    s.className = "segmented small"; if (title) s.title = title;
    items.forEach(([k, l]) => s.appendChild(btn(l, k === cur ? "active" : "", () => set(k))));
    return s;
  };
  function itTools() {
    const t = $("pjTools");
    if (pjDay) {
      const d = parseDay(pjDay);
      const c = btn(`${d.getMonth() + 1}/${d.getDate()} (${DOW[d.getDay()]}) ✕`, "mc-day", () => { pjDay = null; renderProjectsPage(); if (typeof renderMini === "function") renderMini(); });
      c.title = "날짜 거르기 풀기 (미니 캘린더에서 고른 날)";
      t.appendChild(c);
    }
    const chip = document.createElement("button");
    chip.type = "button"; chip.className = "scope-chip" + (itScope === "all" ? " on" : "");
    chip.innerHTML = `<span class="sc-box">${itScope === "all" ? "✓" : ""}</span>프로젝트 포함`;
    chip.title = "프로젝트의 할 일도 함께 보기";
    chip.onclick = () => {
      itScope = itScope === "all" ? "general" : "all"; store("itScope", itScope);
      if (itScope === "general" && itProj && itProj !== "*") { itProj = "*"; store("itProj", "*"); }
      renderProjectsPage();
    };
    t.appendChild(chip);
    // phone: the project filter sits up here as a chip (the add row lives in the ＋ sheet)
    const opts = [{ value: "*", label: "전체", short: "전체 프로젝트" }, { value: "", label: "프로젝트 없음", short: "프로젝트 없음" }];
    const walk = (pid, depth) => childrenOf(pid).forEach((x) => { opts.push({ value: x.id, label: x.name, color: x.color, indent: depth }); walk(x.id, depth + 1); });
    walk(null, 0);
    const f = dropdown({ value: itProjOk() ? itProj : "*", options: opts, cls: "small ph-only it-filter" + (itProj !== "*" ? " on" : ""), title: "프로젝트로 거르기", onChange: (v) => {
      itProj = v; store("itProj", v);
      if (v && v !== "*") { itScope = "all"; store("itScope", "all"); }
      renderProjectsPage(); renderSide();
    } });
    t.appendChild(f);
    const copts = [{ value: "*", label: "전체", short: "전체 태그" }, { value: "", label: "태그 없음", short: "태그 없음" }, ...cats().filter((c) => !c.deleted).map((c) => ({ value: c.id, label: c.name, color: c.color }))];
    const cf = dropdown({ value: itCatOk() ? itCat : "*", options: copts, cls: "small it-filter it-cat" + (itCatOk() && itCat !== "*" ? " on" : ""), title: "태그로 거르기", onChange: (v) => {
      itCat = v; store("itCat", v);
      renderProjectsPage();
    } });
    t.appendChild(cf);
  }
  const mslot = (cls, el) => { const s = document.createElement("div"); s.className = "mslot " + cls; s.appendChild(el); return s; };
  // 할 일 화면's project filter: "*" every project · "" no project · an id = that project and its sub-projects
  let itProj = store("itProj") ?? "*";
  // 할 일 화면's tag filter: "*" every tag · "" no tag · an id = that tag only
  let itCat = store("itCat") ?? "*";
  const itCatOk = () => itCat === "*" || itCat === "" || !!(catById(itCat) && !catById(itCat).deleted);
  const itCatHas = (t) => itCat === "*" || !itCatOk() || (itCat === "" ? !(t.category && catById(t.category) && !catById(t.category).deleted) : t.category === itCat);
  const itProjOk = () => itProj === "*" || itProj === "" || !!projById(itProj);
  function itProjHas(pid) {
    if (itProj === "*" || !itProjOk()) return true;
    const p = projById(pid);
    if (itProj === "") return !p;
    if (!p) return false;
    return p.id === itProj || ancestorsOf(p).some((a) => a.id === itProj);
  }
  function renderItemsView() {
    const top = $("projTop");
    top.className = "pj-items";
    top.innerHTML = "";
    itTools();
    const all = itScope === "all";
    const cols = document.createElement("div");
    cols.className = "it-cols memo-host";
    {
      const card = document.createElement("section");
      card.className = "card it-card";
      const mine = local.todos.filter((t) => (all || isGeneral(t)) && (!pjDay || t.due === pjDay) && (!all || itProjHas(t.projectId)) && itCatHas(t));
      // finished in the last 2 days: stays where it was (struck through), so a wrong tick is easy to undo; older ones go down to 완료한 할 일
      const recentDay = ymd(addDays(new Date(), -2)), recent = (t) => t.done && (t.doneAt || "") >= recentDay;
      const openAll = mine.filter((t) => !t.done), open = mine.filter((t) => !inBundle(t) && (!t.done || recent(t))).sort(byDue), done = mine.filter((t) => t.done && !inBundle(t) && !recent(t));
      const myBundles = bundles().filter((b) => !b.deleted && (all || !bundlePid(b)) && (!all || itProjHas(bundlePid(b))) && (!pjDay || bundleItems(b).some((t) => t.due === pjDay)) && (itCat === "*" || bundleItems(b).some(itCatHas)));
      card.innerHTML = `<div class="card-title">📋 할 일<span class="muted pc-note">${all ? "모든 프로젝트 포함" : "프로젝트 없는 할 일"} · 남은 ${openAll.length}개</span></div>`;
      card.querySelector(".card-title").appendChild(bundleBtn(null));
      const af = addForm(all ? undefined : null);
      af.querySelector(".ta-input").placeholder = all ? "할 일 추가하고 Enter" : "프로젝트 없는 할 일 추가하고 Enter";
      card.appendChild(af);
      const wrap = document.createElement("div");
      wrap.className = "tgroups scroll-list";
      dueGroups(open).forEach(([title, items, cls]) => {
        if (!items.length) return;
        // only just-finished to-dos with a past date: not a warning, just 지난 날짜
        if (cls === "over" && items.every((t) => t.done)) { title = "지난 날짜"; cls = ""; }
        wrap.appendChild(group(title, items, true, cls));
      });
      tbShow = itCatHas; // bundles list only the to-dos of the picked tag
      try { bundleArea(wrap, myBundles, false); } finally { tbShow = null; }
      if (!open.length && !myBundles.length) wrap.innerHTML = '<div class="inbox-empty">프로젝트에 넣기 애매한 일은 여기에 적어 두세요. 나중에 할 일 줄의 ‘프로젝트로’ 버튼으로 프로젝트에 옮길 수 있어요.</div>';
      card.appendChild(wrap);
      fadeScroll(wrap);
      card.appendChild(doneSection(done, true));
      cols.appendChild(mslot("slot-todo", card));
      alignAdd(af, card);
    }
    top.appendChild(cols);
    placeMemo(false);
  }
  // opt: { items(), pin: project whose own memo sits on top, head: element above the search bar, sub: id of the shown project,
  //        kinds / kind / setKind: the filter, rerender(), cls: extra class on the wrap }
  // items may hold { kind: "proj", item: project } for a project's own memo
  function renderMemoColl(top, opt = {}) {
    const getItems = opt.items;
    const rerender = opt.rerender || renderProjectsPage;
    const wrap = document.createElement("div");
    wrap.className = "memo-coll memo-host" + (opt.cls ? " " + opt.cls : "") + (phoneMemo ? " m-open" : "");
    const card = document.createElement("section");
    card.className = "card it-card mc-card";
    card.innerHTML = '<div class="mc-bar"><input class="input mc-q" placeholder="🔍 제목·메모 검색" maxlength="60"></div><ul class="mc-items scroll-list"></ul>';
    if (opt.head) card.insertBefore(opt.head, card.firstChild);
    const bar = card.querySelector(".mc-bar");
    // short labels (할 일 · 기록 · 프로젝트) so the search box keeps its room
    const kinds = seg(opt.kinds.map(([k, l, ...r]) => [k, String(l).replace(/ 메모$/, ""), ...r]), opt.kind, opt.setKind);
    kinds.classList.add("mc-kinds");
    bar.appendChild(kinds);
    // memos are always listed in time order (each one shows its project chip)
    const byOf = () => "date";
    const q = card.querySelector(".mc-q");
    q.value = memoQuery;
    q.oninput = () => {
      const had = !!memoQuery.trim();
      memoQuery = q.value;
      // searching ↔ not: the heading changes (15 days ↔ every day), so the whole list is drawn again
      if (had !== !!memoQuery.trim()) {
        rerender();
        const nq = [...document.querySelectorAll(".mc-q")].find((e) => e.offsetParent); // the new search box keeps the cursor
        if (nq) { nq.focus(); nq.setSelectionRange(nq.value.length, nq.value.length); }
      } else drawList();
    };
    const ul = card.querySelector(".mc-items");
    const qOk = (s) => !memoQuery.trim() || s.toLowerCase().includes(memoQuery.trim().toLowerCase());
    const pick = (li) => {
      if (opt.listOnly) return openMemoTab({ open: li._x });
      phoneMemo = true; wrap.classList.add("m-open"); // phone: the memo takes the screen (✕ = back to the list)
      openMemo(li._x.kind, li._x.item); ul.querySelectorAll(".mc-item").forEach((r) => r.classList.toggle("sel", r === li)); };
    const projLi = (p, pinned) => {
      const li = document.createElement("li");
      li.className = "mc-item mc-pin" + (memoOpen && memoOpen.item === p ? " sel" : "");
      li.innerHTML = `<div class="mc-top"><span class="mc-k">📁</span><span class="mc-t">프로젝트 메모</span><span class="chip" style="--c:${rootOf(p).color}"></span></div><div class="mc-pv"></div>`;
      li.querySelector(".chip").textContent = p.name;
      li.querySelector(".mc-pv").textContent = (p.memo || "").trim().split(/\n+/).join(" · ").slice(0, 140) || (pinned ? "목표, 진행 상황, 참고 링크 등을 적어 두세요" : "");
      li._x = { kind: "proj", item: p };
      li.onclick = () => pick(li);
      return li;
    };
    const itemLi = (x) => {
      if (x.kind === "proj") return projLi(x.item);
      const it = x.item, p = projById(it.projectId);
      const li = document.createElement("li");
      li.className = "mc-item" + (x.kind === "todo" && it.done ? " done" : "") + (x.kind === "todo" && it.done && it.fail ? " fail" : "") + (memoOpen && memoOpen.item === it ? " sel" : "");
      const d = x.date ? parseDay(x.date) : null;
      if (x.date) li.dataset.date = x.date;
      li.innerHTML = `<div class="mc-top"><span class="mc-k">${x.kind === "log" ? "✔️" : it.done ? "●" : "○"}</span><span class="mc-t"></span>${p && byOf() !== "proj" ? `<span class="chip" style="--c:${rootOf(p).color}"></span>` : ""}<span class="mc-d">${d ? `${d.getMonth() + 1}/${d.getDate()} (${DOW[d.getDay()]})${x.time ? " " + x.time : ""}` : ""}</span></div><div class="mc-pv"></div>`;
      li.querySelector(".mc-t").textContent = (opt.sub && p && p.id !== opt.sub && byOf() !== "proj" ? "↳ " : "") + it.title;
      if (p && byOf() !== "proj") li.querySelector(".chip").textContent = p.name;
      li.querySelector(".mc-pv").textContent = (it.memo || "").trim().split(/\n+/).join(" · ").slice(0, 140);
      li._x = x;
      li.onclick = () => pick(li);
      return li;
    };
    const head = (html) => ul.insertAdjacentHTML("beforeend", `<li class="mc-group">${html}</li>`);
    const drawList = () => {
      const items = getItems();
      ul.innerHTML = "";
      const pin = opt.pin && qOk((opt.pin.memo || "") + "\n" + opt.pin.name) ? opt.pin : null;
      if (pin) ul.appendChild(projLi(pin, true));
      if (byOf() === "proj") {
        projGroups(items, (x) => (x.kind === "proj" ? x.item.id : x.item.projectId)).forEach(([, title, list]) => {
          head(title);
          [...list.filter((x) => x.kind === "proj"), ...list.filter((x) => x.kind !== "proj")].forEach((x) => ul.appendChild(itemLi(x)));
        });
      } else {
        // a heading per day (in time order); no date (and project memos) at the bottom
        let last = null;
        const today = todayStr();
        items.filter((x) => x.date).forEach((x) => {
          if (x.date !== last) {
            last = x.date;
            const d = parseDay(x.date);
            head(`${d.getMonth() + 1}/${d.getDate()} (${DOW[d.getDay()]})${x.date === today ? ' <span class="mc-today">오늘</span>' : ""}`);
          }
          ul.appendChild(itemLi(x));
        });
        const undated = items.filter((x) => !x.date);
        if (undated.length) {
          head("날짜 없음");
          [...undated.filter((x) => x.kind !== "proj"), ...undated.filter((x) => x.kind === "proj")].forEach((x) => ul.appendChild(itemLi(x)));
        }
      }
      if (!items.length && !pin) ul.insertAdjacentHTML("beforeend", `<li class="empty-row">${memoQuery.trim() ? "찾는 메모가 없어요" : "할 일이나 기록에 메모를 붙이면 여기에 모여요"}</li>`);
      return items;
    };
    const items = drawList();
    wrap.appendChild(mslot("slot-list", card));
    top.appendChild(wrap);
    fadeScroll(ul);
    // start at today (or the first day after it)
    const now = [...ul.querySelectorAll(".mc-item[data-date]")].find((li) => li.dataset.date >= todayStr());
    if (now && !(memoOpen && ul.querySelector(".mc-item.sel"))) { const g = now.previousElementSibling; ul.scrollTop = (g && g.classList.contains("mc-group") ? g : now).offsetTop - ul.offsetTop; }
    else if (ul.querySelector(".mc-item.sel")) ul.querySelector(".mc-item.sel").scrollIntoView({ block: "nearest" });
    if (opt.listOnly) return; // the calendar's list: a memo opens in the 📄 메모 tab
    if (!memoOpen || !(items.some((x) => x.item === memoOpen.item) || (opt.pin && memoOpen.item === opt.pin))) {
      memoOpen = null;
      const li = ul.querySelector(".mc-item:not(.mc-pin)") || ul.querySelector(".mc-item");
      if (li) { openMemo(li._x.kind, li._x.item, true); li.classList.add("sel"); }
    }
    if (!memoOpen) {
      const empty = document.createElement("section");
      empty.className = "card mc-none";
      empty.innerHTML = `<div class="muted">왼쪽에서 메모를 고르면 여기에서 읽고 고칠 수 있어요.</div>`;
      wrap.appendChild(mslot("slot-memo", empty));
    } else placeMemo(false);
  }
  /* ---------- 📄 메모 tab: every memo gathered (search · kind · day · project); the calendar's 📄 메모 shows the same list ---------- */
  let calMemoOn = false; // the calendar's list panel (closed when the app starts)
  let calMemoKind = ["todo", "log", "proj"].includes(store("calMemoKind")) ? store("calMemoKind") : "all";
  // the list shows 7 days before and after this day (a search looks through every day)
  let memoCenter = null;
  const MEMO_SPAN = 7;
  const memoMid = () => memoCenter || todayStr();
  const memoRange = () => [ymd(addDays(parseDay(memoMid()), -MEMO_SPAN)), ymd(addDays(parseDay(memoMid()), MEMO_SPAN))];
  let memoProj = null; // a project (with its sub-projects): only its memos
  const inMemoProj = (pid) => { if (!memoProj) return true; const p = projById(pid); return !!p && (p.id === memoProj || ancestorsOf(p).some((a) => a.id === memoProj)); };
  const todoMemoDay = (t) => t.due || t.doneAt || "";
  // in the time of the to-do / record itself (not when the memo was written): earlier first, no date last
  function allMemoItems() {
    const q = memoQuery.trim().toLowerCase(), k = calMemoKind, out = [];
    if (k === "all" || k === "todo") local.todos.forEach((t) => { if ((t.memo || "").trim() && inMemoProj(t.projectId)) out.push({ kind: "todo", item: t, date: todoMemoDay(t), time: t.due ? t.time || "" : "" }); });
    if (k === "all" || k === "log") local.logs.forEach((l) => { if ((l.memo || "").trim() && inMemoProj(l.projectId)) out.push({ kind: "log", item: l, date: l.date || "", time: l.time || "" }); });
    if (k === "all" || k === "proj") local.projects.forEach((p) => { if ((p.memo || "").trim() && inMemoProj(p.id)) out.push({ kind: "proj", item: p, date: "", time: "" }); });
    const [a0, b0] = memoRange();
    const sortKey = (x) => (x.date ? x.date + " " + x.time : "~");
    return out.filter((x) => (q ? ((x.item.title || x.item.name) + "\n" + (x.item.memo || "")).toLowerCase().includes(q) : !x.date || (x.date >= a0 && x.date <= b0)))
      .sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  }
  // mini calendar while 📄 메모 is on: a dot per to-do / memo on that day (its project color)
  function memoMiniInfo(key) {
    const k = calMemoKind, list = [];
    if (k === "all" || k === "todo") local.todos.forEach((t) => { if ((t.memo || "").trim() && todoMemoDay(t) === key && inMemoProj(t.projectId)) { const p = projById(t.projectId); list.push({ c: p ? rootOf(p).color : "#8a94a8", t: "☑ " + t.title }); } });
    if (k === "all" || k === "log") local.logs.forEach((l) => { if ((l.memo || "").trim() && l.date === key && inMemoProj(l.projectId)) { const p = projById(l.projectId); list.push({ c: p ? rootOf(p).color : "#8a94a8", t: "✔️ " + l.title }); } });
    const d = parseDay(key);
    return { sel: key === memoCenter, has: false, spent: false, color: null, dots: list.slice(0, 3).map((x) => x.c),
      tip: list.length ? `${d.getMonth() + 1}/${d.getDate()} 메모\n${list.map((x) => x.t).join(" · ")}\n누르면 이날 앞뒤 일주일 메모를 보여요` : "" };
  }
  const memoRedraw = () => { if (tab === "memo") renderMemoTab(); else renderCalMemo(); if (typeof renderMini === "function") renderMini(); };
  // the mini calendar / ‹ › / 오늘: move the 15 days shown
  function setCalMemoDay(d) {
    memoCenter = d && d !== todayStr() ? d : null;
    memoOpen = null;
    memoRedraw();
  }
  const MEMO_KINDS = [["all", "전체"], ["todo", "할 일 메모"], ["log", "기록 메모"], ["proj", "프로젝트 메모"]];
  // the filters in force (day / project), each with ✕
  function memoHead(title, note, closeBtn) {
    const h = document.createElement("div");
    h.className = "card-title mc-title";
    h.innerHTML = title;
    if (note) h.title = note;
    const chips = document.createElement("span");
    chips.className = "mc-chips";
    // ‹ 12/3 – 12/17 › 오늘: 7 days before and after (a search shows every day)
    const nav = document.createElement("span");
    nav.className = "mc-range";
    if (memoQuery.trim()) nav.innerHTML = '<span class="mc-range-t">전체 기간 검색</span>';
    else {
      const [a0, b0] = memoRange(), A = parseDay(a0), B = parseDay(b0);
      const prev = btn("‹", "icon-btn mc-nav", () => setCalMemoDay(ymd(addDays(parseDay(memoMid()), -7))));
      prev.title = "이전 일주일";
      const next = btn("›", "icon-btn mc-nav", () => setCalMemoDay(ymd(addDays(parseDay(memoMid()), 7))));
      next.title = "다음 일주일";
      const t = document.createElement("span");
      t.className = "mc-range-t";
      t.textContent = `${A.getMonth() + 1}/${A.getDate()} – ${B.getMonth() + 1}/${B.getDate()}`;
      nav.append(prev, t, next);
      if (memoCenter) { const tb = btn("오늘", "btn-ghost small mc-today-btn", () => setCalMemoDay(null)); tb.title = "오늘 기준으로"; nav.appendChild(tb); }
    }
    chips.appendChild(nav);
    if (memoProj && projById(memoProj)) {
      const c = btn(`📁 ${projById(memoProj).name} ✕`, "mc-day", () => { memoProj = null; memoOpen = null; memoRedraw(); });
      c.title = "프로젝트 거르기 풀기"; chips.appendChild(c);
    }
    h.appendChild(chips);
    if (closeBtn) h.appendChild(closeBtn);
    return h;
  }
  const memoKindOpts = (redraw) => ({
    items: allMemoItems, kinds: MEMO_KINDS, kind: calMemoKind,
    setKind: (k) => { calMemoKind = k; store("calMemoKind", k); memoOpen = null; redraw(); if (typeof renderMini === "function") renderMini(); },
  });
  // the calendar's 📄 메모: the list only, full height; a memo opens in the 📄 메모 tab
  function renderCalMemo() {
    const host = $("calMemo");
    if (!host || !calMemoOn || !ready) return;
    host.innerHTML = "";
    const x = btn("✕", "icon-btn mc-x", () => setCalMemo(false));
    x.title = "닫기 (Esc)";
    renderMemoColl(host, { ...memoKindOpts(renderCalMemo), head: memoHead("📄 메모 모아보기", "누르면 메모 모아보기 탭에서 열려요", x), cls: "mc-list", rerender: renderCalMemo, listOnly: true });
  }
  // the 📄 메모 tab: the list on the left, the picked memo on the right (read · write · delete)
  function renderMemoTab() {
    const host = $("memoTop");
    if (!host || tab !== "memo" || !ready) return;
    host.innerHTML = "";
    renderMemoColl(host, { ...memoKindOpts(renderMemoTab), head: memoHead("📄 메모 모아보기", ""), rerender: renderMemoTab });
  }
  // jump to the 📄 메모 tab: { open: { kind, item } } opens that memo, { proj } shows one project's memos
  function openMemoTab(o = {}) {
    if (o.proj !== undefined) { memoProj = o.proj; memoCenter = null; }
    if (o.open) {
      const it = o.open.item;
      // make sure the filters let it through
      if (calMemoKind !== "all" && calMemoKind !== o.open.kind) { calMemoKind = "all"; store("calMemoKind", "all"); }
      // its days are in view
      memoCenter = o.open.date && o.open.date !== todayStr() ? o.open.date : null;
      if (memoProj && !inMemoProj(it.projectId)) memoProj = null;
      memoQuery = "";
    }
    showTab("memo");
    if (o.open) { phoneMemo = true; memoOpen = { kind: o.open.kind, item: o.open.item }; renderMemoTab(); openMemo(o.open.kind, o.open.item, true); }
  }
  const openMemoOf = (kind, id) => {
    const item = kind === "todo" ? local.todos.find((t) => t.id === id) : kind === "log" ? local.logs.find((l) => l.id === id) : projById(id);
    if (item) openMemoTab({ open: { kind, item, date: kind === "todo" ? todoMemoDay(item) : item.date || "" } });
  };
  function setCalMemo(on) {
    if (on && matchMedia("(max-width: 760px)").matches) on = false; // phone: the 메모 tab instead
    if (on === calMemoOn) return;
    calMemoOn = on;
    const wrap = document.querySelector("#page-calendar .calendar-wrap");
    $("calMemoBtn").classList.toggle("active", on);
    if (on) renderCalMemo();
    wrap.classList.toggle("memo-on", on);
    if (typeof renderMini === "function") renderMini();
  }
  function initCalMemo() {
    const wrap = document.querySelector("#page-calendar .calendar-wrap"), cal = $("calendar");
    $("calMemoBtn").onclick = () => setCalMemo(!calMemoOn);
    $("calMemoBtn").classList.toggle("active", calMemoOn);
    wrap.classList.add("no-anim");
    wrap.classList.toggle("memo-on", calMemoOn);
    setTimeout(() => wrap.classList.remove("no-anim"), 60);
    if (calMemoOn) renderCalMemo();
    // the calendar re-lays itself out every frame while it morphs
    let raf = 0;
    new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { if (typeof calendar !== "undefined" && calendar && tab === "calendar") calendar.updateSize(); }); }).observe(cal);
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || tab !== "calendar" || !calMemoOn || popup || document.querySelector(".dd-menu, .overlay:not(.hidden)")) return;
      if (!$("modalOverlay").classList.contains("hidden") || !$("calMenu").classList.contains("hidden")) return;
      setCalMemo(false);
    });
  }
  /* ---------- D-day · milestones (단계) ---------- */
  function dday(date) {
    if (!date) return null;
    const n = Math.round((parseDay(date) - startOfDay(new Date())) / 86400000);
    return { n, text: n === 0 ? "D-day" : n > 0 ? `D-${n}` : `D+${-n}`, cls: n < 0 ? "dd-over" : n <= 7 ? "dd-red" : n <= 30 ? "dd-orange" : "dd-gray" };
  }
  const ddBadge = (date, done, extra = "") => {
    const d = !done && dday(date);
    if (!d) return "";
    const dt = parseDay(date);
    return `<span class="dday ${d.cls} ${extra}" title="${extra === "ms" ? "다음 단계" : "마감"} ${dt.getMonth() + 1}/${dt.getDate()} (${DOW[dt.getDay()]})">${d.text}</span>`;
  };
  const projStart = (p) => p.start || (p.created || "").slice(0, 10) || "";
  const msList = (p) => (p.milestones || []).slice().sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999"));
  const nextMs = (p) => msList(p).find((m) => !m.done) || null;
  const md = (date) => { if (!date) return ""; const d = parseDay(date); return `${d.getMonth() + 1}/${d.getDate()}`; };
  function projMeta(p) {
    const c = todoCounts(p.id, true), kids = childrenOf(p.id).filter(visibleProj).length;
    const due = p.due ? dueInfo(p.due, p.status === "done") : null;
    // no to-dos yet: progress = share of finished steps
    const ms = p.milestones || [];
    const pct = c.total || !ms.length ? pctOf(c) : Math.round((ms.filter((m) => m.done).length / ms.length) * 100);
    return { c, pct, text: [c.total ? `${c.open}개의 할 일` : "할 일 없음", kids ? `세부 ${kids}개` : "", due ? due.text : ""].filter(Boolean).join(" · "), due };
  }
  /* ---------- project affiliations (대학원 / 회사 …): created by typing, managed in settings ---------- */
  const groups = () => local.settings.groups;
  const groupById = (id) => groups().find((g) => g.id === id);
  const activeGroups = () => groups().filter((g) => !g.deleted);
  function groupOf(p) {
    const r = p && rootOf(p);
    const g = r && groupById(r.groupId);
    return g && !g.deleted ? g : null;
  }
  let groupFilter = ""; // filter chips were replaced by the fold-open list
  const grpFold = new Set(store("grpFold") || []);
  function createGroup(name) {
    name = (name || "").trim();
    if (!name) return null;
    let g = groups().find((x) => x.name === name);
    if (g) { g.deleted = false; persist("settings"); return g; }
    const used = new Set(groups().map((x) => x.color));
    g = { id: uid(), name, color: PROJ_COLORS.find((c) => !used.has(c)) || PROJ_COLORS[groups().length % PROJ_COLORS.length], deleted: false };
    groups().push(g);
    persist("settings");
    return g;
  }
  function groupPicker(value, onChange, cls = "small grp-pick") {
    const cur = groupById(value);
    return dropdown({
      value: cur && !cur.deleted ? cur.id : "",
      options: [{ value: "", label: "소속 없음", short: "소속" }, ...activeGroups().map((g) => ({ value: g.id, label: g.name, color: g.color }))],
      cls, title: "소속",
      creatable: { placeholder: "소속 이름 입력 후 Enter", onCreate: (n) => { const g = createGroup(n); return g && { value: g.id, label: g.name, color: g.color }; } },
      footer: { label: "⚙ 소속 편집", onClick: () => openSettings("groups") },
      onChange,
    });
  }
  function setGroupFilter(id) { groupFilter = id || ""; store("grpFilter", groupFilter); smooth(() => renderProjectsPage()); }

  function projCard(p) {
    const m = projMeta(p);
    const kids = childrenOf(p.id).filter(visibleProj);
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pj-card" + (p.status === "done" ? " done" : "");
    b.style.setProperty("--c", p.color);
    const nm = nextMs(p);
    b.innerHTML = `<div class="pj-name"><span class="dot"></span><span class="nm"></span>${p.status !== "active" ? `<span class="sub-status s-${p.status}">${STATUS[p.status]}</span>` : ""}${ddBadge(p.due, p.status === "done")}</div>` +
      `<div class="pj-bar-line"><i style="width:${m.pct}%"></i></div>` +
      `<div class="pj-meta">${esc(m.text)}<span>${m.pct}%</span></div>` +
      (nm ? `<div class="pj-next">다음 단계: <b>${esc(nm.title)}</b>${nm.date ? ` · ${md(nm.date)}` : ""}${ddBadge(nm.date, false, "ms")}</div>` : "") +
      `<div class="pj-kids">${kids.length ? kids.slice(0, 3).map((k) => esc(k.name)).join(" · ") + (kids.length > 3 ? ` +${kids.length - 3}` : "") : "세부 프로젝트 없음"}</div>`;
    b.querySelector(".nm").textContent = p.name;
    b.style.viewTransitionName = "pj-" + p.id;
    b.onclick = () => openProject(p.id);
    // dropping onto a card of another affiliation moves the project there
    makeDraggable(b, p.id, () => childrenOf(null), (list, moving, targetId) => {
      const tg = groupOf(projById(targetId));
      moving.groupId = tg ? tg.id : null;
      list.forEach((x, i) => { x.rorder = i + 1; });
    });
    return b;
  }
  function addCard(groupId) {
    const add = document.createElement("button");
    add.type = "button"; add.className = "pj-card add"; add.textContent = "＋ 새 프로젝트";
    add.onclick = () => newProjectFlow(null, groupId);
    return add;
  }
  // card grid as a list of affiliations: each row folds open to show its top-level projects
  function renderProjGrid() {
    const top = $("projTop");
    top.className = "pj-grid-wrap";
    top.innerHTML = "";
    const roots = childrenOf(null).filter(visibleProj);
    const gs = activeGroups();
    const list = document.createElement("div");
    list.className = "grp-list cols";
    [...gs, null].forEach((g) => {
      const items = roots.filter((p) => (groupOf(p) || null) === g);
      if (!g && gs.length && !items.length) return;
      const key = g ? g.id : "none";
      const c = items.reduce((a, p) => { const t = todoCounts(p.id, true); return { done: a.done + t.done, total: a.total + t.total }; }, { done: 0, total: 0 });
      const pct = pctOf(c);
      const sec = document.createElement("section");
      sec.className = "grp-sec" + (grpFold.has(key) ? " folded" : "");
      sec.style.setProperty("--g", g ? g.color : "var(--text-3)");
      const head = document.createElement("button");
      head.type = "button"; head.className = "grp-row";
      head.setAttribute("aria-expanded", String(!grpFold.has(key)));
      head.innerHTML = `<span class="chev">▾</span><span class="gbar"></span><span class="gname"></span><span class="gcount">메인 프로젝트 ${items.length}</span>
        <span class="gprog" title="${c.total ? `할 일 ${c.done}/${c.total} 완료` : "할 일 없음"}"><i style="width:${pct}%"></i></span><span class="gpct">${pct}%</span>`;
      head.querySelector(".gname").textContent = g ? g.name : "소속 없음";
      head.onclick = () => {
        const folded = !grpFold.has(key);
        folded ? grpFold.add(key) : grpFold.delete(key);
        store("grpFold", [...grpFold]);
        sec.classList.toggle("folded", folded);
        head.setAttribute("aria-expanded", String(!folded));
      };
      // drop a card on the row = move it into this affiliation; a folded row opens while hovering
      let openTimer = null;
      head.addEventListener("dragover", (e) => {
        const mv = dragId && projById(dragId);
        if (!mv || parentOf(mv)) return;
        e.preventDefault(); head.classList.add("drop-in");
        if (sec.classList.contains("folded") && !openTimer) openTimer = setTimeout(() => sec.classList.remove("folded"), 450);
      });
      head.addEventListener("dragleave", () => { head.classList.remove("drop-in"); clearTimeout(openTimer); openTimer = null; });
      head.addEventListener("drop", (e) => {
        e.preventDefault(); head.classList.remove("drop-in"); clearTimeout(openTimer);
        const mv = projById(dragId);
        if (!mv) return;
        grpFold.delete(key); store("grpFold", [...grpFold]);
        smooth(() => { mv.groupId = g ? g.id : null; mv.rorder = 1e8; renumberRoots(); persist("projects"); renderProjectsPage(); renderSide(); });
      });
      sec.appendChild(head);
      const body = document.createElement("div");
      body.className = "grp-body";
      const grid = document.createElement("div");
      grid.className = "pj-grid";
      items.forEach((p) => grid.appendChild(projCard(p)));
      grid.appendChild(addCard(g ? g.id : null));
      body.appendChild(grid);
      sec.appendChild(body);
      list.appendChild(sec);
    });
    // add an affiliation by typing
    const add = document.createElement("form");
    add.className = "grp-row grp-add";
    add.innerHTML = '<span class="plus">＋</span><input class="grp-add-in" placeholder="소속 추가 (이름 쓰고 Enter)" title="예: 대학원, 회사, 가족" maxlength="20">';
    const inp = add.querySelector("input");
    add.onsubmit = (e) => {
      e.preventDefault();
      const g = createGroup(inp.value);
      if (!g) return;
      grpFold.delete(g.id); store("grpFold", [...grpFold]);
      smooth(() => { renderProjGrid(); renderSide(); });
      toast(`‘${g.name}’ 소속을 만들었어요. 카드를 끌어다 넣거나 프로젝트에서 소속을 고르세요.`);
    };
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.isComposing) e.preventDefault(); });
    list.appendChild(add);
    top.appendChild(list);
  }
  /* ---------- 타임라인: every project as a bar from start → due, grouped by affiliation ---------- */
  let pjLayout = store("pjLayout") === "tl" ? "tl" : "cards";
  let tlRange = ["m", "q", "y"].includes(store("tlRange")) ? store("tlRange") : "q";
  let tlDone = !!store("tlDone");
  let tlAnchor = startOfDay(new Date());
  const phoneW = () => window.matchMedia && matchMedia("(max-width: 760px)").matches;
  function tlStep(n) { const a = tlAnchor; tlAnchor = tlRange === "m" ? new Date(a.getFullYear(), a.getMonth() + n, 1) : tlRange === "q" ? new Date(a.getFullYear(), a.getMonth() + 3 * n, 1) : new Date(a.getFullYear() + n, 0, 1); renderProjectsPage(); }
  const tlTitle = (s) => `${s.getFullYear()}년 ${tlRange === "m" ? `${s.getMonth() + 1}월` : tlRange === "q" ? `${s.getMonth() / 3 + 1}분기` : ""}`.trim();
  function tlSpan() {
    const a = tlAnchor, y = a.getFullYear(), m = a.getMonth();
    if (tlRange === "m") return [new Date(y, m, 1), new Date(y, m + 1, 1)];
    if (tlRange === "q") { const q = m - (m % 3); return [new Date(y, q, 1), new Date(y, q + 3, 1)]; }
    return [new Date(y, 0, 1), new Date(y + 1, 0, 1)];
  }
  function layoutTools() {
    if (matchMedia("(max-width: 760px)").matches) return; // phone: cards only (a year of months is too cramped)
    const t = $("pjTools");
    t.appendChild(seg([["cards", "▦ 카드"], ["tl", "☰ 타임라인"]], pjLayout, (k) => {
      if (k === pjLayout) return;
      smooth(() => { pjLayout = k; store("pjLayout", k); renderProjectsPage(); });
    }, "보기 방식"));
    if (pjLayout !== "tl") return;
    t.appendChild(seg([["m", "월"], ["q", "분기"], ["y", "연"]], tlRange, (k) => { tlRange = k; store("tlRange", k); renderProjectsPage(); }, "보이는 기간"));
    const [s] = tlSpan();
    const nav = document.createElement("span");
    nav.className = "tl-nav";
    const step = tlStep;
    nav.appendChild(btn("‹", "btn-ghost small", () => step(-1)));
    nav.appendChild(btn("오늘", "btn-ghost small", () => { tlAnchor = startOfDay(new Date()); renderProjectsPage(); }));
    nav.appendChild(btn("›", "btn-ghost small", () => step(1)));
    nav.insertAdjacentHTML("beforeend", `<b class="tl-label">${s.getFullYear()}년 ${tlRange === "m" ? `${s.getMonth() + 1}월` : tlRange === "q" ? `${s.getMonth() / 3 + 1}분기` : ""}</b>`);
    t.appendChild(nav);
    const chip = document.createElement("button");
    chip.type = "button"; chip.className = "scope-chip" + (tlDone ? " on" : "");
    chip.innerHTML = `<span class="sc-box">${tlDone ? "✓" : ""}</span>완료 포함`;
    chip.onclick = () => { tlDone = !tlDone; store("tlDone", tlDone); renderProjectsPage(); };
    t.appendChild(chip);
  }
  function renderTimeline() {
    const top = $("projTop");
    top.className = "pj-grid-wrap";
    top.innerHTML = "";
    const [s, e] = tlSpan();
    const days = Math.round((e - s) / 86400000);
    const pos = (key) => ((parseDay(key) - s) / 86400000 / days) * 100;
    const keyAt = (frac) => ymd(addDays(s, Math.max(0, Math.min(days - 1, Math.round(frac * days)))));
    const shown = (p) => tlDone || phoneW() || p.status !== "done"; // the phone always shows finished ones (dimmed)
    const box = document.createElement("div");
    box.className = "tl card tl-" + tlRange;
    // scale: days for a month, months otherwise (weekends / month starts are shaded lines)
    let scale = "";
    if (tlRange === "m") for (let i = 0; i < days; i++) { const d = addDays(s, i); scale += `<span class="tl-tick${d.getDay() === 0 || d.getDay() === 6 ? " we" : ""}" style="left:${(i / days) * 100}%;width:${100 / days}%">${d.getDate()}</span>`; }
    else for (let d = new Date(s); d < e; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
      const nx = new Date(d.getFullYear(), d.getMonth() + 1, 1);
      scale += `<span class="tl-tick mo" style="left:${pos(ymd(d))}%;width:${((nx - d) / 86400000 / days) * 100}%">${d.getMonth() + 1}월</span>`;
    }
    const t0 = todayStr(), todayIn = t0 >= ymd(s) && t0 < ymd(e);
    // phone: ‹ period › on top of the card (tap the period → today); PC keeps the toolbar
    box.innerHTML = `<div class="tl-mnav"><button type="button" class="tl-mb" aria-label="이전">‹</button><button type="button" class="tl-ml" title="오늘로">${tlTitle(s)}</button><button type="button" class="tl-mb" aria-label="다음">›</button></div><div class="tl-row tl-head"><div class="tl-lbl muted">프로젝트</div><div class="tl-track">${scale}</div></div>`;
    const mb = box.querySelectorAll(".tl-mnav button");
    mb[0].onclick = () => tlStep(-1); mb[2].onclick = () => tlStep(1);
    mb[1].onclick = () => { tlAnchor = startOfDay(new Date()); renderProjectsPage(); };
    const rows = document.createElement("div");
    rows.className = "tl-rows";
    box.appendChild(rows);
    if (todayIn) box.style.setProperty("--today", `${pos(t0) + 50 / days}%`);
    else box.classList.add("no-today");
    const addRow = (p, sub) => {
      const row = document.createElement("div");
      row.className = "tl-row" + (sub ? " sub" : "") + (p.status === "done" ? " done" : "");
      row.style.setProperty("--c", rootOf(p).color);
      row.innerHTML = `<button type="button" class="tl-lbl"><span class="dot"></span><span class="nm"></span>${ddBadge(p.due, p.status === "done")}</button><div class="tl-track"></div>`;
      row.querySelector(".nm").textContent = p.name;
      row.querySelector(".tl-lbl").onclick = () => openProject(p.id);
      const track = row.querySelector(".tl-track");
      let st = projStart(p), du = p.due;
      if (du && st > du) st = du;
      if (du) {
        const bar = document.createElement("div");
        bar.className = "tl-bar";
        const m = projMeta(p);
        bar.innerHTML = `<i class="tl-fill" style="width:${m.pct}%"></i><span class="tl-bt"></span><span class="tl-h hs" title="시작일 끌기"></span><span class="tl-h he" title="마감일 끌기"></span>`;
        bar.querySelector(".tl-bt").textContent = sub ? "" : `${p.name} · ${m.pct}%`;
        bar.title = `${p.name}\n${md(st)} → ${md(du)} · ${m.pct}%\n누르면 열고, 양 끝을 끌면 기간이 바뀌어요`;
        const paint = (a, b) => { const l = Math.max(0, pos(a)), r = Math.min(100, pos(b) + 100 / days); bar.style.left = l + "%"; bar.style.width = Math.max(0.6, r - l) + "%"; bar.classList.toggle("cut-l", pos(a) < 0); bar.classList.toggle("cut-r", pos(b) + 100 / days > 100); bar.classList.toggle("out", r <= 0 || l >= 100); };
        paint(st, du);
        // drag an end → new start / due; a plain click opens the project
        bar.onpointerdown = (ev) => {
          if (ev.button !== 0) return;
          const h = ev.target.closest(".tl-h");
          const rect = track.getBoundingClientRect();
          let a = st, b = du, moved = false;
          bar.setPointerCapture(ev.pointerId);
          bar.onpointermove = (mv) => {
            if (!h) return;
            if (Math.abs(mv.clientX - ev.clientX) > 3) moved = true;
            const k = keyAt((mv.clientX - rect.left) / rect.width);
            if (h.classList.contains("hs")) a = k <= b ? k : b; else b = k >= a ? k : a;
            paint(a, b); bar.classList.add("dragging");
            bar.dataset.tip = h.classList.contains("hs") ? `시작 ${md(a)}` : `마감 ${md(b)}`;
          };
          bar.onpointerup = () => {
            bar.onpointermove = bar.onpointerup = null;
            if (!moved) return openProject(p.id);
            if (a !== projStart(p)) p.start = a;
            p.due = b;
            persist("projects"); renderProjectsPage(); renderSide();
            if (calendar) calendar.refetchEvents();
          };
        };
        track.appendChild(bar);
      } else {
        // no due date yet: drag across the row to give it a period
        row.classList.add("undated");
        track.insertAdjacentHTML("beforeend", '<span class="tl-hint"><span class="tl-hx">막대를 </span>끌어서 기간 정하기</span>');
        track.onpointerdown = (ev) => {
          if (ev.button !== 0) return;
          const rect = track.getBoundingClientRect();
          const k0 = keyAt((ev.clientX - rect.left) / rect.width);
          const ghost = document.createElement("div");
          ghost.className = "tl-bar ghost";
          track.appendChild(ghost);
          let a = k0, b = k0;
          const paint = () => { const l = pos(a), r = pos(b) + 100 / days; ghost.style.left = l + "%"; ghost.style.width = r - l + "%"; ghost.dataset.tip = `${md(a)} → ${md(b)}`; };
          paint();
          track.setPointerCapture(ev.pointerId);
          track.onpointermove = (mv) => { const k = keyAt((mv.clientX - rect.left) / rect.width); [a, b] = k < k0 ? [k, k0] : [k0, k]; paint(); };
          track.onpointerup = () => {
            track.onpointermove = track.onpointerup = null;
            p.start = a; p.due = b;
            persist("projects"); renderProjectsPage(); renderSide();
            toast(`${p.name}: ${md(a)} → ${md(b)}`);
          };
        };
      }
      msList(p).forEach((m) => {
        if (!m.date) return;
        const x = pos(m.date) + 50 / days;
        if (x < 0 || x > 100) return;
        track.insertAdjacentHTML("beforeend", `<span class="tl-ms${m.done ? " done" : ""}" style="left:${x}%" title="◆ ${esc(m.title)} · ${md(m.date)}${m.done ? " (완료)" : ""}">◆</span>`);
      });
      return row;
    };
    const roots = childrenOf(null).filter(shown);
    const gs = activeGroups();
    const undated = [];
    [...gs, null].forEach((g) => {
      const items = roots.filter((p) => (groupOf(p) || null) === g);
      if (!items.length) return;
      if (gs.length) rows.insertAdjacentHTML("beforeend", `<div class="tl-grp" style="--g:${g ? g.color : "var(--text-3)"}"><span class="gbar"></span>${esc(g ? g.name : "소속 없음")}</div>`);
      items.forEach((p) => {
        const fam = [p, ...descendantsOf(p.id).filter(shown)];
        fam.forEach((x, i) => (x.due ? rows.appendChild(addRow(x, i > 0)) : undated.push([x, i > 0])));
      });
    });
    if (undated.length) {
      rows.insertAdjacentHTML("beforeend", '<div class="tl-grp none"><span class="gbar"></span>마감 없음<span class="tl-hx"> · 막대를 끌어서 기간 정하기</span></div>');
      undated.forEach(([x, sub]) => rows.appendChild(addRow(x, sub)));
    }
    if (!roots.length) rows.innerHTML = '<div class="muted tl-empty">진행 중인 프로젝트가 없어요</div>';
    top.appendChild(box);
  }
  // to-dos that belong to no project
  const isGeneral = (t) => !t.projectId || !projById(t.projectId);
  // dashboard above the project columns: today · this week · finished · active projects, deadlines, stalled projects
  // 대시보드: A 오늘 (big numbers) · B 챙길 것 (only what needs action) · C 흐름 (12 weeks + this week vs last)
  // · D 프로젝트 (progress ring + where today sits in the project's period) · E 다음 마감 (5; 3 on the phone)
  let dbFlow = store("dbFlow") === "grass" ? "grass" : "week"; // phone: which 흐름 view shows
  function renderDash() {
    const t0 = todayStr(), today = parseDay(t0), DAY = 86400000;
    const todos = local.todos, open = todos.filter((t) => !t.done);
    const todayAll = todos.filter((t) => t.due === t0), todayDone = todayAll.filter((t) => t.done).length;
    const overdue = open.filter((t) => t.due && t.due < t0).sort(byDue);
    const doneOn = (k) => todos.filter((t) => t.done && t.doneAt === k).length;
    const week = weekOf(t0), lastWeek = weekOf(ymd(addDays(today, -7)));
    const perDay = week.map(doneOn), perLast = lastWeek.map(doneOn);
    const doneWeek = perDay.reduce((a, v) => a + v, 0), doneLast = perLast.reduce((a, v) => a + v, 0);
    const roots = childrenOf(null).filter(visibleProj);
    const active = roots.filter((p) => p.status === "active");
    const avg = active.length ? Math.round(active.reduce((a, p) => a + pctOf(todoCounts(p.id, true)), 0) / active.length) : 0;
    const dday = (due) => { const n = Math.round((parseDay(due) - today) / DAY); return n === 0 ? "D-day" : n > 0 ? `D-${n}` : `D+${-n}`; };
    // per project: progress, where today sits between start and due, days since anything happened
    const info = roots.map((p) => {
      const ids = new Set([p.id, ...descendantsOf(p.id).map((d) => d.id)]);
      const mine = todos.filter((t) => ids.has(t.projectId));
      const c = todoCounts(p.id, true), pct = pctOf(c);
      const st = projStart(p), due = p.due || "";
      const span = st && due ? (parseDay(due) - parseDay(st)) / DAY : 0;
      const timePct = span > 0 ? Math.max(0, Math.min(100, Math.round(((today - parseDay(st)) / DAY / span) * 100))) : null;
      const last = mine.map((t) => (t.done && t.doneAt) || (t.created || "").slice(0, 10)).filter(Boolean).sort().pop();
      const idle = last ? Math.round((today - parseDay(last)) / DAY) : 0;
      const live = p.status === "active";
      return { p, c, pct, due, timePct, idle, stale: live && c.open > 0 && idle >= 7, behind: live && due && due >= t0 && timePct != null && timePct - pct >= 20 && (parseDay(due) - today) / DAY <= 14 };
    }).sort((a, b) => (a.p.status === "done") - (b.p.status === "done") || (a.due || "9999").localeCompare(b.due || "9999"));
    const trend = doneWeek > doneLast ? `<span class="up">▲ 지난주보다 ${doneWeek - doneLast}개 더</span>` : doneWeek < doneLast ? `<span class="down">지난주 ${doneLast}개</span>` : "지난주와 같아요";

    const dash = document.createElement("section");
    dash.className = "pj-dash db";
    dash.innerHTML = `
      <div class="db-card db-hero">
        <div class="db-next"><div class="db-lb">다음 일정</div><div class="db-ev">…</div><div class="db-sub"></div></div>
        <div><div class="db-lb">오늘 남은 할 일</div><div class="db-big">${todayAll.length - todayDone}<small>/ ${todayAll.length}</small></div><div class="db-sub">${todayDone ? `${todayDone}개 끝냈어요` : todayAll.length ? "아직 시작 전" : "오늘 마감 없음"}</div></div>
        <div><div class="db-lb">기한 지남</div><div class="db-big${overdue.length ? " red" : ""}">${overdue.length}<small>개</small></div><div class="db-sub">${overdue.length ? "챙길 것에서 바로 처리" : "밀린 게 없어요"}</div></div>
        <div><div class="db-lb">이번 주 완료</div><div class="db-big">${doneWeek}<small>개</small></div><div class="db-sub">${trend}</div></div>
        <div><div class="db-lb">진행 중 프로젝트</div><div class="db-big">${active.length}<small>개</small></div><div class="db-sub">평균 ${avg}%</div></div>
      </div>
      <div class="db-card db-alert"><div class="db-ttl">⚠️ 챙길 것 <small>여기 있는 것만 보면 돼요</small></div><ul></ul></div>
      <div class="db-card db-flow"><div class="db-ttl">📈 흐름 <small>최근 12주 완료 · 이번 주와 지난주</small><span class="db-leg">적음<i class="l0"></i><i class="l1"></i><i class="l2"></i><i class="l3"></i><i class="l4"></i>많음</span></div>
        <div class="segmented small db-seg"><button type="button" data-v="week">이번 주</button><button type="button" data-v="grass">12주</button></div>
        <div class="db-flow-body"><div class="db-grass"></div><div class="db-week"></div></div>
        <div class="db-sub db-flow-note">회색 = 지난주 · 파랑 = 이번 주</div></div>
      <div class="db-card db-proj"><div class="db-ttl">📁 프로젝트 <small>링 = 진행률 · 세로선 = 기간 중 오늘</small></div><div class="db-plist"></div></div>
      <div class="db-card db-due"><div class="db-ttl">⏰ 다음 마감</div><ul></ul></div>`;

    // A: next timed event today or tomorrow (from the calendar cache; nothing to show without one)
    const evBox = dash.querySelector(".db-ev"), evSub = dash.querySelector(".db-next .db-sub");
    (async () => {
      let evs = [];
      try { const ids = visibleIds(); evs = ids.length ? await listEvents(ids, isoLocal(today), isoLocal(addDays(today, 2))) : []; } catch { /* no events */ }
      const now = Date.now();
      const nx = evs.filter((e) => !e.allDay && new Date(e.start).getTime() > now).sort((a, b) => a.start.localeCompare(b.start))[0];
      if (!nx) { evBox.textContent = "남은 일정 없음"; evBox.classList.add("none"); evSub.textContent = "오늘·내일"; return; }
      const at = new Date(nx.start), mins = Math.round((at - now) / 60000);
      evBox.textContent = `${fmtTime(nx.start)} ${nx.title || "(제목 없음)"}`;
      evBox.style.setProperty("--c", colorOf(nx));
      evSub.textContent = ymd(at) !== t0 ? "내일" : mins < 60 ? `${mins}분 뒤` : `${Math.floor(mins / 60)}시간 뒤`;
    })();

    // B: overdue to-dos (check them off here), stalled projects, projects running behind near their due
    const al = dash.querySelector(".db-alert ul");
    const pill = (cls, text) => `<span class="db-pill ${cls}">${text}</span>`;
    const doneBtn = (t) => { const b = document.createElement("button"); b.type = "button"; b.className = "tcheck"; b.title = "완료"; b.onclick = (e) => { e.stopPropagation(); setTodo(t, { done: true }); toast(`‘${t.title}’ 완료`); }; return b; };
    overdue.slice(0, 6).forEach((t) => {
      const li = document.createElement("li"), p = projById(t.projectId);
      li.innerHTML = `${pill("red", `${Math.round((today - parseDay(t.due)) / DAY)}일 지남`)}<span class="db-t"></span>`;
      li.querySelector(".db-t").textContent = t.title;
      li.prepend(doneBtn(t));
      if (p) { li.classList.add("link"); li.onclick = () => openProject(p.id); }
      al.appendChild(li);
    });
    if (overdue.length > 6) al.insertAdjacentHTML("beforeend", `<li class="db-more">기한 지난 할 일 ${overdue.length - 6}개 더</li>`);
    info.filter((x) => x.stale || x.behind).forEach((x) => {
      const li = document.createElement("li");
      li.className = "link";
      li.innerHTML = `${x.stale ? pill("yel", `${x.idle}일째 멈춤`) : pill("yel", dday(x.due))}<span class="db-t"></span><span class="db-m">${x.stale ? `남은 할 일 ${x.c.open}개` : `진행 ${x.pct}%`}</span>`;
      li.querySelector(".db-t").textContent = x.p.name;
      li.onclick = () => openProject(x.p.id);
      al.appendChild(li);
    });
    if (!al.children.length) al.innerHTML = '<li class="db-empty">챙길 게 없어요 👍</li>';

    // C: 12 weeks of finished to-dos (Sun–Sat columns), and this week next to last week
    const g = dash.querySelector(".db-grass"), w0 = addDays(parseDay(week[0]), -77);
    for (let i = 0; i < 84; i++) {
      const k = ymd(addDays(w0, i)), n = k > t0 ? -1 : doneOn(k);
      const cell = document.createElement("i");
      cell.className = n < 0 ? "fut" : "l" + (n === 0 ? 0 : n === 1 ? 1 : n <= 2 ? 2 : n <= 4 ? 3 : 4);
      if (n >= 0) cell.title = `${+k.slice(5, 7)}/${+k.slice(8)} · ${n}개`;
      g.appendChild(cell);
    }
    const maxD = Math.max(1, ...perDay, ...perLast);
    dash.querySelector(".db-week").innerHTML = week.map((k, i) => `<div class="${k === t0 ? "today" : ""}"><span class="db-bars"><i class="last" style="height:${Math.round((perLast[i] / maxD) * 56) + 3}px" title="지난주 ${perLast[i]}개"></i><i class="${k > t0 ? "fut" : ""}" style="height:${Math.round((perDay[i] / maxD) * 56) + 3}px" title="이번 주 ${perDay[i]}개"></i></span>${DOW[i]}</div>`).join("");
    const flow = dash.querySelector(".db-flow");
    const setFlow = (v) => { dbFlow = v; flow.dataset.v = v; flow.querySelectorAll(".db-seg button").forEach((b) => b.classList.toggle("active", b.dataset.v === v)); };
    flow.querySelectorAll(".db-seg button").forEach((b) => { b.onclick = () => { setFlow(b.dataset.v); store("dbFlow", b.dataset.v); }; });
    setFlow(dbFlow);

    // D: each main project — ring, name, progress bar with today's place in its period, D-day
    const pl = dash.querySelector(".db-plist");
    if (!info.length) pl.innerHTML = '<div class="db-empty">프로젝트가 없어요</div>';
    info.forEach((x) => {
      const r = document.createElement("div");
      r.className = "db-prow" + (x.p.status === "done" ? " done" : "");
      r.style.setProperty("--c", x.p.color);
      r.style.setProperty("--p", x.pct + "%");
      const late = x.due && x.due < t0 && x.p.status !== "done";
      r.innerHTML = `<span class="db-ring"><b>${x.pct}%</b></span><span class="db-pn"></span><span class="db-tl"><i style="width:${x.pct}%"></i>${x.timePct != null && x.p.status !== "done" ? `<em style="left:${x.timePct}%" title="기간 중 오늘"></em>` : ""}</span><span class="db-dd${late || x.behind ? " red" : ""}">${x.p.status === "done" ? "완료" : x.due ? dday(x.due) : "마감 없음"}</span>`;
      r.querySelector(".db-pn").textContent = x.p.name;
      r.title = `${x.p.name} · 할 일 ${x.c.done}/${x.c.total}`;
      r.onclick = () => openProject(x.p.id);
      pl.appendChild(r);
    });

    // E: the next due to-dos
    const du = dash.querySelector(".db-due ul");
    const next = open.filter((t) => t.due && t.due >= t0).sort(byDue).slice(0, 5);
    const tmr = ymd(addDays(today, 1));
    next.forEach((t) => {
      const li = document.createElement("li"), p = projById(t.projectId);
      const lbl = t.due === t0 ? "오늘" : t.due === tmr ? "내일" : `${+t.due.slice(5, 7)}/${+t.due.slice(8)}`;
      li.innerHTML = `${pill(t.due <= tmr ? "yel" : "gray", lbl)}${p ? `<span class="db-dot" style="--c:${rootOf(p).color}"></span>` : ""}<span class="db-t"></span>`;
      li.querySelector(".db-t").textContent = t.title;
      li.prepend(doneBtn(t));
      if (p) { li.classList.add("link"); li.onclick = () => openProject(p.id); li.title = p.name; }
      du.appendChild(li);
    });
    if (!next.length) du.innerHTML = '<li class="db-empty">다가오는 마감이 없어요</li>';
    return dash;
  }
  function renderIndexTabs() {
    const top = $("projTop");
    top.className = "pj-tabs";
    top.innerHTML = "";
    const activeRoot = rootOf(projById(selProject)).id;
    const mk = (cls, html, onclick, title) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "pj-tab " + cls; b.innerHTML = html; b.onclick = onclick;
      if (title) b.title = title;
      top.appendChild(b); return b;
    };
    mk("home", "⊞", goGrid, "프로젝트 카드 보기");
    childrenOf(null)
      .filter((p) => p.id === activeRoot || (visibleProj(p) && (!groupFilter || (groupOf(p) || {}).id === groupFilter)))
      .forEach((p) => {
        const g = groupOf(p);
        const tp = projMeta(p).pct;
        const b = mk((p.id === activeRoot ? "on" : "") + (g ? " has-g" : ""), `<span class="dot"></span><span class="nm"></span>${ddBadge(p.due, p.status === "done")}<span class="tab-pct">${tp}%</span>`, () => openProject(p.id), g ? `${g.name} · ${p.name}` : p.name);
        b.style.setProperty("--c", p.color);
        if (g) b.style.setProperty("--g", g.color);
        b.style.viewTransitionName = "pj-" + p.id;
        b.querySelector(".nm").textContent = p.name;
        makeDraggable(b, p.id, () => childrenOf(null), (list) => list.forEach((x, i) => { x.rorder = i + 1; }));
      });
    mk("plus", "＋", () => newProjectFlow(), "새 프로젝트");
  }
  function renderSubStrip(p) {
    const parent = childrenOf(p.id).length || !parentOf(p) ? p : projById(parentOf(p));
    const strip = document.createElement("div");
    strip.className = "pj-strip" + (stripPrev !== parent.id ? " enter" : "");
    stripRoot = parent.id;
    // overview card: wider, tinted with the project color, shows everything under the parent
    const m0 = projMeta(parent), kids = childrenOf(parent.id).filter((k) => visibleProj(k) || k.id === p.id);
    const ov = document.createElement("button");
    ov.type = "button";
    ov.className = "sub-card overview" + (parent.id === p.id ? " on" : " mini-home");
    ov.style.setProperty("--c", parent.color);
    ov.style.viewTransitionName = "pj-ov";
    ov.title = parent.id === p.id ? "상위 프로젝트와 세부 프로젝트의 할 일·일정을 한꺼번에 봐요" : "메인 프로젝트로 돌아가기";
    ov.innerHTML = `<div class="sc-kicker">전체 보기</div><div class="sc-name"><span class="sc-nm"></span></div><div class="sc-prog"><div class="pj-bar-line"><i style="width:${m0.pct}%"></i></div><span class="sc-pct">${m0.pct}%</span></div><div class="pj-meta">세부 ${kids.length}개 · ${m0.c.total ? `${m0.c.total}개 중 ${m0.c.done}개 완료` : "할 일 없음"}</div>`;
    ov.querySelector(".sc-nm").textContent = parent.name;
    ov.onclick = () => { fold.delete(parent.id); openProject(parent.id); };
    strip.appendChild(ov);
    strip.insertAdjacentHTML("beforeend", `<span class="strip-div" title="세부 프로젝트 ${kids.length}개"><i></i><span class="sd-lbl"><b>${kids.length}</b>세부</span><i></i></span>`);
    kids.forEach((x) => {
      const m = projMeta(x);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "sub-card" + (x.id === p.id ? " on" : "") + (x.status === "done" ? " done" : "");
      b.style.setProperty("--c", x.color);
      b.style.viewTransitionName = "sc-" + x.id;
      b.style.viewTransitionClass = "sc";
      b.innerHTML = `<div class="sc-name">${x.order ? `<span class="sc-no">${x.order}</span>` : ""}<span class="sc-nm"></span></div><div class="sc-prog"><div class="pj-bar-line"><i style="width:${m.pct}%"></i></div><span class="sc-pct">${m.pct}%</span></div><div class="pj-meta">${esc(m.text)}</div>`;
      b.querySelector(".sc-nm").textContent = x.name;
      b.onclick = () => { fold.delete(parent.id); openProject(x.id); };
      makeDraggable(b, x.id, () => childrenOf(parent.id), (list) => list.forEach((k, i) => { k.order = i + 1; }));
      strip.appendChild(b);
    });
    const add = document.createElement("button");
    add.type = "button"; add.className = "sub-card add"; add.textContent = "＋ 세부 추가";
    add.onclick = () => newProjectFlow(parent.id);
    strip.appendChild(add);
    // cards come in one after another (only the first time this strip shows up)
    [...strip.children].forEach((el, i) => el.style.setProperty("--i", i));
    return strip;
  }
  function phoneSubNav(p) {
    const parent = childrenOf(p.id).length || !parentOf(p) ? p : projById(parentOf(p));
    const kids = childrenOf(parent.id).filter((k) => visibleProj(k) || k.id === p.id);
    const nav = document.createElement("div");
    nav.className = "ph-subnav";
    const home = document.createElement("button");
    home.type = "button"; home.className = "psn-home"; home.textContent = "⌂"; home.title = "메인 프로젝트";
    home.style.setProperty("--c", parent.color);
    home.onclick = () => { fold.delete(parent.id); openProject(parent.id); };
    const name = document.createElement("button");
    name.type = "button"; name.className = "psn-name"; name.textContent = parent.name;
    name.onclick = home.onclick;
    nav.append(home, name);
    const sep = document.createElement("span"); sep.className = "psn-sep"; sep.textContent = "›";
    if (!kids.length) {
      const add = document.createElement("button");
      add.type = "button"; add.className = "psn-add"; add.textContent = "＋ 세부";
      add.onclick = () => newProjectFlow(parent.id);
      nav.append(sep, add);
      return nav;
    }
    const cur = kids.find((k) => k.id === p.id);
    const pick = document.createElement("button");
    pick.type = "button"; pick.className = "psn-pick";
    pick.innerHTML = cur ? `<b>${cur.order || kids.indexOf(cur) + 1}</b><span></span><i>▾</i>` : `<span>전체</span><i>▾</i>`;
    if (cur) pick.querySelector("span").textContent = cur.name;
    nav.append(sep, pick);
    pick.onclick = (e) => {
      e.stopPropagation();
      const open = nav.querySelector(".psn-menu");
      if (open) { open.remove(); return; }
      const menu = document.createElement("div");
      menu.className = "psn-menu";
      const row = (label, no, on, go, cls = "") => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "psn-row" + (on ? " on" : "") + cls;
        b.innerHTML = `<b>${no}</b><span></span>`;
        b.querySelector("span").textContent = label;
        b.onclick = (ev) => { ev.stopPropagation(); menu.remove(); go(); };
        menu.appendChild(b);
      };
      row(`전체 (${parent.name})`, "⌂", !cur, () => { fold.delete(parent.id); openProject(parent.id); });
      kids.forEach((k, i) => row(k.name, k.order || i + 1, k.id === p.id, () => { fold.delete(parent.id); openProject(k.id); }));
      row("세부 추가", "＋", false, () => newProjectFlow(parent.id), " add");
      menu.style.left = pick.offsetLeft + "px";
      nav.appendChild(menu);
      const away = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener("click", away, true); } };
      setTimeout(() => document.addEventListener("click", away, true), 0);
    };
    return nav;
  }
  function doneSection(done, showProject) {
    const box = document.createElement("div");
    if (!done.length) return box;
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "link-btn done-toggle";
    btn.textContent = `${showDoneTodos ? "▾" : "▸"} 완료한 할 일 ${done.length}개`;
    btn.onclick = () => { showDoneTodos = !showDoneTodos; renderProjectsPage(); };
    box.appendChild(btn);
    if (showDoneTodos) {
      // most recently finished first; 5 rows show, the rest scroll inside the box
      const list = [...done].sort((a, b) => (b.doneAt || "").localeCompare(a.doneAt || "") || (b.created || "").localeCompare(a.created || ""));
      const g = group("완료", list, showProject, "done-group");
      box.appendChild(g);
      fadeScroll(g.querySelector(".todos"));
    }
    return box;
  }
  // the name box has a fixed width (keeps the progress bar in place); typing stops once the text fills it
  const measureCtx = document.createElement("canvas").getContext("2d");
  function limitToWidth(input, wrap) {
    const avail = () => { const cs = getComputedStyle(input); return input.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 2; };
    const width = (v) => { const cs = getComputedStyle(input); measureCtx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`; return measureCtx.measureText(v).width; };
    const meter = wrap.querySelector(".pd-meter b");
    const paint = () => { meter.style.width = Math.min(100, (width(input.value) / avail()) * 100) + "%"; };
    let tipTimer;
    const blocked = () => {
      wrap.classList.remove("shake"); void wrap.offsetWidth; wrap.classList.add("shake", "tip");
      clearTimeout(tipTimer); tipTimer = setTimeout(() => wrap.classList.remove("tip"), 1800);
    };
    const enforce = () => {
      let v = input.value;
      if (width(v) <= avail()) { paint(); return; }
      let caret = input.selectionStart ?? v.length;
      while (v.length && width(v) > avail()) {        // drop the most recently typed/pasted characters
        if (caret > 0) { v = v.slice(0, caret - 1) + v.slice(caret); caret--; } else v = v.slice(0, -1);
      }
      input.value = v; input.setSelectionRange(caret, caret);
      paint(); blocked();
    };
    input.addEventListener("input", (e) => { if (!e.isComposing) enforce(); else paint(); });
    input.addEventListener("compositionend", enforce);
    input.addEventListener("focus", paint);
    requestAnimationFrame(paint);
  }

  // 단계 strip under the header: ● done · ◉ current · ○ upcoming, each with its date, D-day and to-dos
  let msFolded = !!store("msFolded");
  let tdGroup = store("tdGroup") === "due" ? "due" : "ms";
  let pdTab = ["todo", "ms"].includes(store("pdTab")) ? store("pdTab") : "todo";
  function msStrip(p) {
    const list = msList(p), cur = nextMs(p);
    const box = document.createElement("div");
    box.className = "ms-strip" + (msFolded ? " folded" : "") + (list.length ? "" : " empty");
    box.style.setProperty("--c", rootOf(p).color);
    const head = document.createElement("button");
    head.type = "button"; head.className = "ms-fold";
    const doneN = list.filter((m) => m.done).length;
    head.innerHTML = `<span class="chev">▾</span>단계<span class="ms-n">${list.length ? `${doneN}/${list.length}` : ""}</span>${cur ? `<span class="ms-cur">지금: ${esc(cur.title)}</span>` : ""}`;
    head.title = msFolded ? "단계 펼치기" : "단계 접기";
    head.onclick = () => { msFolded = !msFolded; store("msFolded", msFolded); box.classList.toggle("folded", msFolded); head.title = msFolded ? "단계 펼치기" : "단계 접기"; };
    box.appendChild(head);
    const track = document.createElement("div");
    track.className = "ms-track";
    list.forEach((m, i) => {
      const st = m.done ? "done" : m === cur ? "cur" : "up";
      const tds = local.todos.filter((t) => t.msId === m.id);
      const b = document.createElement("button");
      b.type = "button"; b.className = "ms-step " + st;
      b.innerHTML = `<i class="ms-dot" title="${m.done ? "완료 취소" : "완료로 표시"}">${m.done ? "✓" : ""}</i><span class="ms-txt"><b></b><span class="ms-sub">${m.date ? md(m.date) : "날짜 없음"}${ddBadge(m.date, m.done)}${tds.length ? `<span class="ms-td">할 일 ${tds.filter((t) => t.done).length}/${tds.length}</span>` : ""}</span></span>`;
      b.querySelector("b").textContent = m.title;
      b.onclick = (e) => {
        if (e.target.closest(".ms-dot")) { m.done = !m.done; persist("projects"); renderProjectsPage(); renderSide(); return; }
        msEdit(b, p, m);
      };
      if (i) track.insertAdjacentHTML("beforeend", `<span class="ms-line${m.done || st === "cur" ? " on" : ""}"></span>`);
      stepDrop(b, m.id);
      track.appendChild(b);
    });
    const add = document.createElement("button");
    add.type = "button"; add.className = "ms-add"; add.textContent = "＋ 단계 추가";
    add.onclick = () => msEdit(add, p, null);
    track.appendChild(add);
    box.appendChild(track);
    return box;
  }
  // small editor under a step: name · date · delete
  function msEdit(anchor, p, m) {
    document.querySelectorAll(".ms-pop").forEach((x) => x.remove());
    const pop = document.createElement("form");
    pop.className = "ms-pop";
    pop.innerHTML = `<input class="input mp-name" maxlength="60" placeholder="단계 이름 (예: 초안 제출)">
      <div class="mp-when"><button type="button" class="input pick-btn mp-date"><span class="dd-label"></span><span class="dd-caret">▾</span></button><button type="button" class="mp-clear" title="날짜 지우기" aria-label="날짜 지우기">✕</button></div>
      <div class="mp-row">${m ? '<button type="button" class="btn-danger mp-del">삭제</button>' : ""}<span class="spacer"></span><button type="button" class="btn-ghost mp-cancel">취소</button><button type="submit" class="btn-primary">${m ? "저장" : "추가"}</button></div>`;
    const name = pop.querySelector(".mp-name"), dateBtn = pop.querySelector(".mp-date"), clear = pop.querySelector(".mp-clear");
    // the date is picked with the app's own calendar (no browser date box)
    const date = { value: m ? m.date || "" : "" };
    const paintDate = () => {
      const d = date.value ? parseDay(date.value) : null;
      dateBtn.querySelector(".dd-label").textContent = d ? `📅 ${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}. (${DOW[d.getDay()]})` : "날짜 없음";
      dateBtn.classList.toggle("empty", !d);
      clear.classList.toggle("hidden", !d);
    };
    dateBtn.onclick = () => openDatePicker(dateBtn, date.value, (v) => { date.value = v; paintDate(); });
    clear.onclick = () => { date.value = ""; paintDate(); };
    paintDate();
    name.value = m ? m.title : "";
    const close = () => { pop.remove(); document.removeEventListener("pointerdown", outside, true); };
    const outside = (e) => { if (!pop.contains(e.target) && !(e.target.closest && e.target.closest(".dp-pop"))) close(); };
    pop.onsubmit = (e) => {
      e.preventDefault();
      const t = name.value.trim();
      if (!t) return name.focus();
      if (m) Object.assign(m, { title: t, date: date.value });
      else (p.milestones = p.milestones || []).push({ id: uid(), title: t, date: date.value, done: false });
      persist("projects"); close(); renderProjectsPage(); renderSide();
      if (calendar) calendar.refetchEvents();
    };
    pop.querySelector(".mp-cancel").onclick = close;
    const del = pop.querySelector(".mp-del");
    if (del) del.onclick = () => {
      p.milestones = p.milestones.filter((x) => x !== m);
      local.todos.forEach((t) => { if (t.msId === m.id) t.msId = null; });
      persist("projects"); persist("todos"); close(); renderProjectsPage(); renderSide();
      if (calendar) calendar.refetchEvents();
    };
    pop.onkeydown = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.left = Math.min(r.left, innerWidth - 300) + "px";
    pop.style.top = r.bottom + 6 + "px";
    setTimeout(() => document.addEventListener("pointerdown", outside, true), 0);
    name.focus();
  }

  // 단계 · 할 일 as one line running down the card: ✓ done steps, ◉ the current one (open, with its to-dos), ○ later ones.
  // A step's line shows its name, how far its to-dos are, and its date; pressing it opens or closes the step.
  let sfOpen = {}, sfFocus = null; // step id → opened/closed by hand (otherwise only the current step is open) · quick-add box to refocus
  function stepFlow(p, steps, mine, overview) {
    const cur = nextMs(p);
    const box = document.createElement("div");
    box.className = "step-flow open-list";
    const sortRows = (list) => [...list.filter((t) => !t.done).sort(byDue), ...list.filter((t) => t.done).sort(byDue)];
    const rows = (list) => {
      const ul = document.createElement("ul");
      ul.className = "todos";
      sortRows(list).forEach((t) => ul.appendChild(todoRow(t, overview && t.projectId !== p.id)));
      markChips(ul);
      return ul;
    };
    steps.forEach((m) => {
      const tds = mine.filter((t) => t.msId === m.id), doneN = tds.filter((t) => t.done).length;
      const st = m.done ? "done" : m === cur ? "now" : "next";
      const isOpen = sfOpen[m.id] !== undefined ? sfOpen[m.id] : st === "now";
      const pct = tds.length ? Math.round((doneN / tds.length) * 100) : m.done ? 100 : 0;
      const el = document.createElement("div");
      el.className = `sf-step ${st}${isOpen ? " open" : ""}`;
      el.innerHTML = `<div class="sf-rail"><button type="button" class="sf-node" title="${m.done ? "완료 취소" : "이 단계를 완료로 표시"}">${m.done ? "✓" : ""}</button><span class="sf-line"></span></div>
        <div class="sf-main"><div class="sf-head" role="button" tabindex="0" title="${isOpen ? "접기" : "펼쳐서 할 일 보기"}"><b class="sf-name"></b>${st === "now" ? ddBadge(m.date, m.done) : ""}<button type="button" class="sf-edit" title="이름·날짜 바꾸기 / 삭제" aria-label="단계 편집">✎</button><span class="sf-sp"></span><span class="sf-bar"><i style="width:${pct}%"></i></span><span class="sf-n">${tds.length ? `${doneN}/${tds.length}` : ""}</span><span class="sf-date">${m.date ? md(m.date) : ""}</span></div></div>`;
      el.querySelector(".sf-name").textContent = m.title;
      const head = el.querySelector(".sf-head");
      el.querySelector(".sf-node").onclick = () => { m.done = !m.done; delete sfOpen[m.id]; persist("projects"); renderProjectsPage(); renderSide(); };
      el.querySelector(".sf-edit").onclick = (e) => { e.stopPropagation(); msEdit(head, p, m); };
      const toggle = () => { sfOpen[m.id] = !isOpen; renderProjectsPage(); };
      head.onclick = toggle;
      head.onkeydown = (e) => { if (e.target === head && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); toggle(); } };
      if (isOpen) {
        const body = document.createElement("div");
        body.className = "sf-body";
        if (tds.length) body.appendChild(rows(tds));
        // a to-do typed here goes straight into this step
        const f = document.createElement("form");
        f.className = "sf-add";
        f.innerHTML = '<input maxlength="200" placeholder="＋ 이 단계에 할 일 추가">';
        const inp = f.querySelector("input");
        f.onsubmit = (e) => {
          e.preventDefault();
          const title = inp.value.trim();
          if (!title) return;
          local.todos.push({ id: uid(), title, done: false, doneAt: null, due: "", time: null, endTime: null, projectId: p.id, category: null, msId: m.id, created: new Date().toISOString() });
          sfFocus = m.id;
          persist("todos"); renderProjectsPage(); renderSide();
        };
        inp.onkeydown = (e) => { if (e.key === "Escape") { inp.value = ""; inp.blur(); } };
        if (sfFocus === m.id) { sfFocus = null; requestAnimationFrame(() => { if (inp.isConnected) inp.focus(); }); }
        body.appendChild(f);
        el.querySelector(".sf-main").appendChild(body);
      }
      stepDrop(el, m.id);
      box.appendChild(el);
    });
    // to-dos that belong to no step come last
    const loose = mine.filter((t) => !t.done && !steps.some((x) => x.id === t.msId));
    if (loose.length) {
      const el = document.createElement("div");
      el.className = "sf-step none open";
      el.innerHTML = `<div class="sf-rail"><span class="sf-node">·</span></div><div class="sf-main"><div class="sf-head"><b class="sf-name">단계 없는 할 일</b><span class="sf-sp"></span><span class="sf-n">${loose.length}</span><span class="sf-date"></span></div><div class="sf-body"></div></div>`;
      el.querySelector(".sf-body").appendChild(rows(loose));
      stepDrop(el, null);
      box.appendChild(el);
    }
    return box;
  }

  function renderProjectDetail(p) {
    const main = $("projMain");
    main.innerHTML = "";
    const subs = descendantsOf(p.id);
    const c = todoCounts(p.id, true);
    const pct = c.total ? Math.round((c.done / c.total) * 100) : 0;
    let strip = renderSubStrip(p);
    main.appendChild(strip);
    const body = document.createElement("div");
    body.className = "pd-body";
    main.appendChild(body);

    // the line above the title always takes the same height: a path for sub-projects, a label for the main one
    const crumbs = ancestorsOf(p);
    const bc = document.createElement("div");
    bc.className = "crumbs";
    body.appendChild(bc);
    if (!crumbs.length) bc.innerHTML = `<span class="crumb-main" style="--c:${p.color}">메인 프로젝트</span>`;
    {
      crumbs.forEach((a) => {
        const b = document.createElement("button");
        b.type = "button"; b.textContent = a.name; b.style.setProperty("--c", a.color);
        b.onclick = () => openProject(a.id);
        bc.appendChild(b);
        bc.insertAdjacentHTML("beforeend", "<span>›</span>");
      });
    }

    // header: left = number + name + progress (above to-dos), right = status / parent / due / delete (above memo)
    const head = document.createElement("header");
    head.className = "pd-head";
    head.style.setProperty("--c", p.color);
    head.innerHTML = `
      <div class="pd-left">
        <button type="button" class="pd-color" title="색 바꾸기"></button>
        <span class="pd-no"></span>
        <span class="pd-name-wrap"><input class="pd-name" maxlength="80" spellcheck="false"><i class="pd-meter"><b></b></i><span class="pd-tip">이름은 칸 너비까지만 쓸 수 있어요</span></span>
        <div class="pd-progress" title="${c.total ? `${c.done}/${c.total} 완료${subs.length ? " (세부 프로젝트 포함)" : ""}` : "할 일 없음"}">
          <div class="bar"><span style="width:${pct}%"></span></div><span class="pd-pct">${c.total ? `${pct}%` : "0%"}</span>
        </div>
        ${ddBadge(p.due, p.status === "done", "pd-dd")}
      </div>
      <div class="pd-right">
        <span class="pd-status"></span>
        <span class="pd-group"></span>
        <span class="pd-parent"></span>
        <span class="pd-period" title="기간: 시작 → 마감"><span class="pd-start"></span><span class="pd-arrow">→</span><span class="pd-due"></span></span>
        <span class="spacer"></span>
        ${(p.memo || "").trim() ? '<button type="button" class="btn-ghost small pd-memo-btn" title="예전에 써 둔 프로젝트 메모">📁 메모</button>' : ""}
        <button type="button" class="btn-danger small pd-del">삭제</button>
      </div>`;
    head.style.setProperty("--pc", p.color);
    if (parentOf(p)) head.querySelector(".pd-color").remove(); // sub-projects follow the main colour; the number sits here instead
    body.appendChild(head);
    // phone: one line at the top of the project card — ⌂ main › [current ▾]; the ▾ opens the list of 세부 projects
    if (matchMedia("(max-width: 760px)").matches) head.prepend(phoneSubNav(p));

    const colors = document.createElement("div");
    colors.className = "pd-colors hidden";
    PROJ_COLORS.forEach((col) => {
      const s = document.createElement("button");
      s.type = "button"; s.className = "swatch" + (col === p.color ? " sel" : ""); s.style.setProperty("--c", col);
      s.onclick = () => { p.color = col; persist("projects"); renderProjectsPage(); renderSide(); };
      colors.appendChild(s);
    });
    const own = colorButton(p.color, (v) => { p.color = v; persist("projects"); renderProjectsPage(); renderSide(); }, "swatch cp-custom" + (PROJ_COLORS.includes(p.color) ? "" : " sel"));
    own.title = "직접 고르기 (#HEX · RGB)";
    colors.appendChild(own);
    body.appendChild(colors);

    // priority number among siblings (sub-projects only)
    if (parentOf(p)) {
      const sibs = childrenOf(parentOf(p));
      head.querySelector(".pd-no").appendChild(dropdown({
        value: String(p.order || sibs.indexOf(p) + 1),
        options: sibs.map((_, i) => ({ value: String(i + 1), label: `${i + 1}번`, short: `#${i + 1}` })),
        cls: "no-pick", title: "중요도 번호 (작을수록 앞)",
        onChange: (v) => { setOrder(p, Number(v)); persist("projects"); renderProjectsPage(); renderSide(); },
      }));
    }

    const nameInput = head.querySelector(".pd-name");
    nameInput.value = p.name;
    limitToWidth(nameInput, head.querySelector(".pd-name-wrap"));
    nameInput.onkeydown = (e) => { if (e.key === "Enter") nameInput.blur(); if (e.key === "Escape") { nameInput.value = p.name; nameInput.blur(); } };
    nameInput.onchange = () => {
      const v = nameInput.value.trim();
      const other = v && findProject(v);
      if (!v || (other && other !== p)) { if (other && other !== p) toast("같은 이름의 프로젝트가 이미 있어요", true); nameInput.value = p.name; return; }
      if (v === p.name) return;
      p.aliases = [...new Set([...(p.aliases || []), p.name])].filter((a) => a !== v);
      p.name = v;
      persist("projects");
      // refresh every place that shows the name, without rebuilding this header
      stripPrev = stripRoot;
      const fresh = renderSubStrip(p); strip.replaceWith(fresh); strip = fresh;
      const sn = head.querySelector(".ph-subnav"); if (sn) sn.replaceWith(phoneSubNav(p));
      renderIndexTabs(); renderSide(); renderProjectList();
      if (calendar) calendar.refetchEvents();
      if (projCal) projCal.refetchEvents();
    };
    const colorBtn = head.querySelector(".pd-color");
    if (colorBtn) colorBtn.onclick = () => colors.classList.toggle("hidden");

    const STATUS_COLORS = { active: "var(--accent)", paused: "#8a94a8", done: "#3ecf8e" };
    head.querySelector(".pd-status").appendChild(dropdown({
      value: p.status,
      options: Object.entries(STATUS).map(([k, v]) => ({ value: k, label: v, color: STATUS_COLORS[k] })),
      cls: "small", title: "진행 상태",
      onChange: (v) => { p.status = v; persist("projects"); renderProjectsPage(); renderSide(); },
    }));
    // affiliation: set on the top-level project, sub-projects inherit it
    const gHolder = head.querySelector(".pd-group");
    if (!parentOf(p)) gHolder.appendChild(groupPicker(p.groupId, (v) => { p.groupId = v || null; persist("projects"); renderIndexTabs(); renderSide(); }));
    else {
      const g = groupOf(p);
      gHolder.innerHTML = `<span class="grp-inherit" title="소속은 최상위 프로젝트에서 바꿀 수 있어요"${g ? ` style="--g:${g.color}"` : ""}><span class="gdot"></span></span>`;
      gHolder.firstChild.append(g ? g.name : "소속 없음");
    }
    const banned = new Set([p.id, ...subs.map((s) => s.id)]);
    const parentOpts = [{ value: "", label: "상위 없음 (최상위)", short: "상위: 없음" }];
    const walkOpts = (parentId, depth) => childrenOf(parentId).forEach((x) => {
      if (banned.has(x.id)) return;
      parentOpts.push({ value: x.id, label: x.name, color: x.color, indent: depth, short: `상위: ${x.name}` });
      walkOpts(x.id, depth + 1);
    });
    walkOpts(null, 0);
    // main projects have no parent picker; sub-projects can move under another project
    if (!parentOf(p)) head.querySelector(".pd-parent").remove();
    else head.querySelector(".pd-parent").appendChild(dropdown({
      value: parentOf(p) || "",
      options: parentOpts, cls: "small", title: "상위 프로젝트",
      onChange: (v) => {
        const old = parentOf(p), oldGroup = groupOf(p);
        p.parentId = v || null; p.order = null;
        if (!p.parentId) { p.rorder = 1e8; p.groupId = oldGroup ? oldGroup.id : null; }
        renumber(old); renumber(p.parentId); renumberRoots();
        persist("projects"); renderProjectsPage(); renderSide();
      },
    }));
    head.querySelector(".pd-due").appendChild(dueChip(p.due, p.status === "done", (v) => { p.due = v; persist("projects"); renderProjectsPage(); renderSide(); }, "마감일 설정"));
    // start date: defaults to the day the project was made
    const sc = dueChip(projStart(p), true, (v) => { p.start = v || ""; persist("projects"); renderProjectsPage(); }, "시작일");
    sc.classList.add("start-chip");
    if (!p.start) sc.title = "시작일 (따로 정하지 않아서 만든 날로 보여요)";
    head.querySelector(".pd-start").appendChild(sc);
    const memoB = head.querySelector(".pd-memo-btn");
    if (memoB) memoB.onclick = () => openMemo("proj", p);
    const del = head.querySelector(".pd-del");
    del.onclick = () => armDelete(del, () => {
      const up = parentOf(p);
      local.todos.forEach((t) => { if (t.projectId === p.id) t.projectId = up; });
      local.logs.forEach((l) => { if (l.projectId === p.id) l.projectId = up; });
      persist("logs");
      local.projects.forEach((x) => { if (x.parentId === p.id) { x.parentId = up; x.order = null; if (!up) x.groupId = p.groupId || null; } });
      local.projects = local.projects.filter((x) => x !== p);
      renumber(up); renumberRoots();
      persist("projects"); persist("todos");
      selProject = up;
      renderProjectsPage(); renderSide(); renderProjectList();
      toast(up ? "삭제했어요. 할 일과 세부 프로젝트는 상위 프로젝트로 옮겼어요" : "삭제했어요. 할 일은 '모든 할 일'에, 세부 프로젝트는 최상위로 옮겼어요");
    });

    // steps are no longer a strip above the cards (nor a phone tab): they run down the to-do card, each with its to-dos

    // overview (a project with sub-projects) shows everything below it; a sub-project shows only itself
    const scope = [p, ...subs];
    const scopeIds = new Set(scope.map((x) => x.id));
    const overview = subs.length > 0;

    // this project's memos are gathered in the 📄 메모 tab
    const modeSeg = () => {
      const b = btn("📄 이 프로젝트 메모 모아보기 ›", "btn-ghost small pd-mode", () => openMemoTab({ proj: p.id }));
      b.title = "메모 모아보기에서 이 프로젝트(세부 프로젝트 포함)의 메모만 보기";
      return b;
    };

    const grid = document.createElement("div");
    grid.className = "pd-grid memo-host";
    const left = document.createElement("section");
    left.className = "card pd-todo";
    const steps = msList(p);
    left.innerHTML = `<div class="card-title">${steps.length ? "단계 · 할 일" : "📋 할 일"}${overview ? '<span class="muted pc-note">세부 프로젝트 할 일 포함</span>' : ""}</div>`;
    left.querySelector(".card-title").appendChild(modeSeg());
    const addStep = btn("＋ 단계 추가", "link-btn sf-new", () => msEdit(addStep, p, null));
    addStep.title = "일을 단계로 나누기 (예: 예비 실험 → 본 실험 → 정리)";
    left.querySelector(".card-title").appendChild(addStep);
    const af = addForm(p.id, overview ? scope : null, steps);
    left.appendChild(af);
    alignAdd(af, left);
    const mine = local.todos.filter((t) => scopeIds.has(t.projectId) && !inBundle(t));
    const open = mine.filter((t) => !t.done).sort(byDue);
    const myBundles = bundles().filter((b) => !b.deleted && scopeIds.has(bundlePid(b)));
    const inStep = (t) => steps.some((x) => x.id === t.msId);
    let ul;
    if (steps.length) ul = stepFlow(p, steps, mine, overview);
    else {
      ul = document.createElement("ul");
      ul.className = "todos open-list";
      open.forEach((t) => ul.appendChild(todoRow(t, overview && t.projectId !== p.id)));
      if (!open.length && !myBundles.length) ul.innerHTML = '<li class="empty-row">남은 할 일이 없어요</li>';
      markChips(ul);
    }
    bundleArea(ul, myBundles, false);
    left.appendChild(ul);
    fadeScroll(ul);
    // finished to-dos of a step stay under that step; the rest gather here
    left.appendChild(doneSection(mine.filter((t) => t.done && !inStep(t)), overview));

    // project calendar: to-dos with a due date only (no calendar events)
    const calCard = document.createElement("section");
    calCard.className = "card";
    calCard.innerHTML = '<div class="card-title row-title">프로젝트 일정<span class="muted pc-note">' +
      (overview ? "이 프로젝트와 세부 프로젝트 것은 진하게, 나머지는 흐리게" : parentOf(p) ? "이 세부 프로젝트 것은 진하게, 나머지는 흐리게" : "이 프로젝트 것은 진하게, 나머지는 흐리게") +
      '</span><button type="button" class="link-btn pd-add-ev">＋ 할 일 추가</button></div><div class="pd-cal"></div>';
    calCard.querySelector(".pd-add-ev").onclick = () => {
      const s = startOfDay(new Date());
      openEditor({ start: s, end: addDays(s, 1), allDay: true, project: p.name, kind: "todo" });
    };

    const colL = document.createElement("div"); colL.className = "pd-col";
    colL.appendChild(left);
    const colR = document.createElement("div"); colR.className = "pd-col cal-col";
    colR.appendChild(calCard);
    grid.appendChild(colL); grid.appendChild(colR);
    body.appendChild(grid);
    mountProjectCalendar(p, calCard.querySelector(".pd-cal"), scope);
    placeMemo(false);
  }
  /* ---------- time grid (기록 › 일기, left side): 05:00 → 05:00 in 10-minute cells.
     The day's to-dos and events are dropped on it (or painted with the mouse) to record what was actually done.
     Stored with the day's journal entry only; Google events are never changed. ---------- */
  const TG_ROWS = 24, TG_N = 144;
  let TG_ROW_H = 26; // fitted to the card height so all 24 rows show without scrolling
  let tgRO = null;
  const TG_COLORS = ["#4f8cff", "#f2667a", "#3ecf8e", "#f5b94a", "#a78bfa", "#2ec4d6", "#f08a4b", "#ec5c9a", "#14b8a6", "#8a94a8"];
  let tgBrush = null, tgSel = null, tgKill = null;
  let jtItems = new Map(); // key → { title, color, cells } for the day shown
  const tgTime = (i) => { const m = 300 + i * 10; return `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`; };
  const tgDur = (n) => { const h = Math.floor(n / 6), m = (n % 6) * 10; return [h ? `${h}시간` : "", m ? `${m}분` : ""].filter(Boolean).join(" ") || "0분"; };
  const hasMemo = (t) => !!((t.memo || "").trim() || (t.tt && t.tt.length));
  // overlapping blocks share a row: each gets a lane, and every block knows how many lanes its overlap group uses
  function tgLanes(blocks) {
    const sorted = [...blocks].sort((a, b) => a.s - b.s || b.e - a.e);
    const out = new Map();
    let group = [], groupEnd = -1, ends = [];
    const close = () => { const n = Math.max(1, ends.length); group.forEach((b) => (out.get(b.id).n = n)); group = []; ends = []; };
    sorted.forEach((b) => {
      if (b.s >= groupEnd) { close(); groupEnd = -1; }
      let lane = ends.findIndex((e) => e <= b.s);
      if (lane < 0) { lane = ends.length; ends.push(b.e); } else ends[lane] = b.e;
      out.set(b.id, { lane, n: 1 });
      group.push(b);
      groupEnd = Math.max(groupEnd, b.e);
    });
    close();
    return out;
  }
  // the week (Sun–Sat) that holds a date
  const weekOf = (key) => { const d = parseDay(key); const s = addDays(d, -d.getDay()); return [...Array(7)].map((_, i) => ymd(addDays(s, i))); };

  // older versions kept time blocks on each project: move them into the journal, day by day
  function migrateTimeBlocks() {
    let moved = false;
    local.projects.forEach((p) => {
      if (p.tg) {
        const scope = local.todos.filter((t) => { const q = projById(t.projectId); return q && rootOf(q) === p; }).sort((a, b) => (a.created || "").localeCompare(b.created || ""));
        Object.entries(p.tg).forEach(([day, list]) => {
          if (!list || !list.length) return;
          const e = local.journal[day] || { text: "", moods: [] };
          e.tt = [...(e.tt || []), ...list.map((b) => {
            const t = local.todos.find((x) => x.id === b.todo);
            return { id: b.id || uid(), key: "todo:" + b.todo, title: t ? t.title : "(삭제된 할 일)", color: TG_COLORS[Math.max(0, scope.indexOf(t)) % TG_COLORS.length], s: b.s, e: b.e };
          })];
          local.journal[day] = e;
        });
        delete p.tg; moved = true;
      }
      if ("tgOn" in p) { delete p.tgOn; moved = true; }
    });
    local.todos.forEach((t) => { if ("tgOn" in t) { delete t.tgOn; moved = true; } });
    if (moved) { persist("journal"); persist("projects"); persist("todos"); }
  }

  /* habit tracker (per main project, under the project memo) */
  let hbWeekKey = null;
  function habitBox(p) {
    const root = rootOf(p);
    const box = document.createElement("section");
    box.className = "hb";
    const paint = () => {
      const t0 = todayStr();
      const week = weekOf(hbWeekKey || t0);
      const a = parseDay(week[0]), z = parseDay(week[6]);
      box.innerHTML = `<div class="hb-head"><span class="card-title">습관</span><button type="button" class="icon-btn hb-nav" data-w="-7" title="지난주">‹</button><span class="hb-range">${a.getMonth() + 1}/${a.getDate()} – ${z.getMonth() + 1}/${z.getDate()}</span><button type="button" class="icon-btn hb-nav" data-w="7" title="다음 주">›</button>${hbWeekKey && !week.includes(t0) ? '<button type="button" class="link-btn hb-this">이번 주</button>' : ""}</div>
        <div class="hb-grid"></div><form class="hb-add"><input class="hb-in" placeholder="습관 추가 (이름 쓰고 Enter)" maxlength="30"></form>`;
      box.querySelectorAll(".hb-nav").forEach((b) => (b.onclick = () => { hbWeekKey = ymd(addDays(parseDay(week[0]), Number(b.dataset.w))); paint(); }));
      const th = box.querySelector(".hb-this");
      if (th) th.onclick = () => { hbWeekKey = null; paint(); };
      const hg = box.querySelector(".hb-grid");
      const habits = root.habits || [];
      hg.innerHTML = '<div class="hb-row hb-dow"><span></span>' + week.map((k, i) => `<span class="${i === 0 ? "sun" : i === 6 ? "sat" : ""}${k === t0 ? " today" : ""}">${DOW[i]}</span>`).join("") + "<span></span><span></span></div>";
      if (!habits.length) hg.insertAdjacentHTML("beforeend", '<div class="muted hb-empty">매일 챙길 일(예: 수조 물 갈기)을 추가하면 요일별로 체크할 수 있어요</div>');
      habits.forEach((hb) => {
        const row = document.createElement("div");
        row.className = "hb-row";
        row.style.setProperty("--c", root.color);
        // streak: consecutive checked days ending today (or yesterday, when today isn't checked yet)
        let streak = 0, k = hb.done && hb.done[t0] ? t0 : ymd(addDays(parseDay(t0), -1));
        while (hb.done && hb.done[k]) { streak++; k = ymd(addDays(parseDay(k), -1)); }
        const cnt = week.filter((x) => hb.done && hb.done[x]).length;
        row.innerHTML = '<span class="hb-name" title="더블클릭하면 이름을 바꿔요"></span>' +
          week.map((x) => `<button type="button" class="hb-c${hb.done && hb.done[x] ? " on" : ""}${x === t0 ? " today" : ""}" data-d="${x}" aria-label="${x}"></button>`).join("") +
          `<span class="hb-stat" title="연속 ${streak}일 · 이 주 ${cnt}/7">${streak > 1 ? `🔥${streak}` : ""}<i>${cnt}/7</i></span><button type="button" class="hb-del" title="습관 삭제">✕</button>`;
        const nm = row.querySelector(".hb-name");
        nm.textContent = hb.name;
        nm.ondblclick = () => {
          const inp = document.createElement("input");
          inp.className = "hb-rename"; inp.value = hb.name; inp.maxLength = 30;
          nm.replaceWith(inp); inp.focus(); inp.select();
          const done = () => { const v = inp.value.trim(); if (v) hb.name = v; persist("projects"); paint(); };
          inp.onblur = done;
          inp.onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) inp.blur(); if (e.key === "Escape") { inp.value = hb.name; inp.blur(); } };
        };
        row.querySelectorAll(".hb-c").forEach((c) => (c.onclick = () => {
          hb.done = hb.done || {};
          if (hb.done[c.dataset.d]) delete hb.done[c.dataset.d]; else hb.done[c.dataset.d] = true;
          persist("projects"); paint();
        }));
        const del = row.querySelector(".hb-del");
        del.onclick = () => armDelete(del, () => { root.habits = root.habits.filter((x) => x !== hb); persist("projects"); paint(); });
        hg.appendChild(row);
      });
      const form = box.querySelector(".hb-add"), inp = form.querySelector("input");
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.isComposing) e.preventDefault(); });
      form.onsubmit = (e) => {
        e.preventDefault();
        const v = inp.value.trim();
        if (!v) return;
        root.habits = [...(root.habits || []), { id: uid(), name: v, done: {} }];
        persist("projects"); paint();
        box.querySelector(".hb-in").focus();
      };
    };
    paint();
    return box;
  }

  /* the day's to-dos and events as chips: drag onto the time grid, or click to paint with one */
  async function renderJTray() {
    const tray = $("jTray");
    const key = jDate;
    const t0 = parseDay(key), t1 = addDays(t0, 1);
    let evs = [];
    try { const ids = visibleIds(); evs = ids.length ? await listEvents(ids, isoLocal(t0), isoLocal(t1)) : []; } catch { /* shown as no events */ }
    if (key !== jDate || tab !== "journal") return;
    const items = [];
    evs.sort((a, b) => (a.allDay === b.allDay ? a.start.localeCompare(b.start) : a.allDay ? -1 : 1)).forEach((e) => {
      const mins = e.allDay ? 60 : Math.max(10, (new Date(e.end) - new Date(e.start)) / 60000);
      items.push({ key: `ev:${e.calendarId}|${e.id}`, kind: "ev", title: e.title, color: colorOf(e), cells: Math.max(1, Math.round(mins / 10)), when: e.allDay ? "종일" : fmtTime(e.start), at: e.allDay ? null : new Date(e.start) });
    });
    local.todos.filter((t) => t.due === key).sort(byDue).forEach((t) => {
      const p = projById(t.projectId), r = todoRange(t);
      const cells = r ? Math.max(1, Math.round((r.end - r.start) / 600000)) : 3;
      items.push({ key: "todo:" + t.id, kind: "todo", title: t.title, color: p ? rootOf(p).color : "#8a94a8", cells, done: t.done, project: p ? p.name : "", when: t.time || "" });
    });
    local.logs.filter((l) => l.date === key).sort((a, b) => (a.time || "99").localeCompare(b.time || "99")).forEach((l) => {
      const p = projById(l.projectId), r = logRange(l);
      const cells = r ? Math.max(1, Math.round((r.end - r.start) / 600000)) : 3;
      items.push({ key: "log:" + l.id, kind: "log", title: l.title, color: p ? rootOf(p).color : "#8a94a8", cells, project: p ? p.name : "", when: "" }); // a record's time shows only in the calendar
    });
    // blocks already on the grid keep their own title / color, even when the source is gone
    jtItems = new Map(items.map((x) => [x.key, x]));
    tray.innerHTML = `<div class="jt-head"><span class="card-title">${key === todayStr() ? "오늘" : "이날"} 일정·할 일·기록</span><span class="muted">끌어다 놓거나, 눌러서 칠해요</span></div><div class="jt-chips"></div>`;
    const box = tray.querySelector(".jt-chips");
    if (!items.length) box.innerHTML = '<span class="muted jt-empty">이날 마감인 할 일이나 일정이 없어요</span>';
    items.forEach((x) => {
      const c = document.createElement("button");
      c.type = "button";
      c.className = "jt-chip " + x.kind + (x.done ? " done" : "") + (tgBrush === x.key ? " on" : "");
      c.style.setProperty("--c", x.color);
      c.dataset.k = x.key;
      c.draggable = true;
      c.innerHTML = `${x.kind === "ev" ? `<span class="jt-when">${esc(x.when)}</span>` : `${x.kind === "log" ? '<span class="jt-lmark">✓</span>' : `<span class="jt-box${x.done ? " on" : ""}"></span>`}${x.when ? `<span class="jt-when">${esc(x.when)}</span>` : ""}`}<span class="jt-t"></span>`;
      c.querySelector(".jt-t").textContent = x.title;
      c.title = `${x.title}${x.project ? ` · ${x.project}` : ""}\n타임테이블에 끌어다 놓으면 ${x.kind === "ev" ? "일정 길이만큼" : "30분"} 블록이 생겨요 · 누르면 이 색으로 칠하기`;
      c.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/jt", x.key); e.dataTransfer.effectAllowed = "copy"; });
      c.onclick = () => { tgBrush = tgBrush === x.key ? null : x.key; paintBrush(); };
      box.appendChild(c);
    });
    const er = document.createElement("button");
    er.type = "button"; er.className = "jt-chip eraser" + (tgBrush === "erase" ? " on" : ""); er.dataset.k = "erase"; er.innerHTML = '<span class="jt-t">지우개</span>';
    er.title = "끌어서 지우기 (우클릭 드래그도 지워져요)";
    er.onclick = () => { tgBrush = tgBrush === "erase" ? null : "erase"; paintBrush(); };
    box.appendChild(er);
  }
  function paintBrush() {
    document.querySelectorAll("#jTray .jt-chip").forEach((c) => c.classList.toggle("on", c.dataset.k === tgBrush));
    const g = document.querySelector("#jTT .tg-grid");
    if (g) g.classList.toggle("painting", !!tgBrush);
  }

  function renderJTT() {
    const box = $("jTT");
    const key = jDate;
    const entry = () => local.journal[key] || {};
    let blocks = (entry().tt || []).map((b) => ({ ...b }));
    const total = blocks.reduce((a, b) => a + b.e - b.s, 0);
    box.innerHTML = `<div class="jt-head"><span class="card-title">타임테이블</span><span class="muted jt-sum">${total ? `기록 ${tgDur(total)}` : "05:00 – 다음 날 05:00"}</span></div><div class="tg-scroll"><div class="tg-grid${tgBrush ? " painting" : ""}"></div></div>`;
    const grid = box.querySelector(".tg-grid");
    let html = "";
    for (let r = 0; r < TG_ROWS; r++) {
      html += `<div class="tg-h">${pad((5 + r) % 24)}</div>`;
      for (let c = 0; c < 6; c++) html += '<div class="tg-c"></div>';
    }
    grid.innerHTML = html + '<div class="tg-layer"></div><div class="tg-tip" style="display:none"></div>';
    const layer = grid.querySelector(".tg-layer"), tip = grid.querySelector(".tg-tip");
    const paintBlocks = () => {
      layer.innerHTML = "";
      const lanes = tgLanes(blocks);
      blocks.forEach((b) => {
        const { lane, n } = lanes.get(b.id) || { lane: 0, n: 1 };
        const h = (TG_ROW_H - 3) / n;
        for (let r = Math.floor(b.s / 6); r * 6 < b.e; r++) {
          const a = Math.max(b.s, r * 6), z = Math.min(b.e, r * 6 + 6);
          if (z <= a) continue;
          const el = document.createElement("div");
          el.className = "tg-blk" + (a > b.s ? " cont-l" : "") + (z < b.e ? " cont-r" : "") + (n > 1 ? " lane" : "") + (n > 2 ? " thin" : "") + (tgSel === b.id ? " sel" : "");
          el.style.cssText = `--c:${b.color};left:calc(30px + (100% - 30px) * ${a % 6} / 6);width:calc((100% - 30px) * ${z - a} / 6);top:${r * TG_ROW_H + 1.5 + lane * h}px;height:${h}px`;
          el.dataset.id = b.id;
          if (a === b.s) el.innerHTML = `<span>${esc(b.title)}</span><i class="tg-hdl l"></i>`;
          if (z === b.e) el.insertAdjacentHTML("beforeend", '<i class="tg-hdl r"></i><button type="button" class="tg-x" title="블록 삭제">✕</button>');
          el.title = `${b.title} · ${tgTime(b.s)}–${tgTime(b.e)} (${tgDur(b.e - b.s)})\n끌면 이동 · 양 끝을 끌면 길이 조절 · 다른 항목을 골라 끌면 겹쳐 칠하기`;
          layer.appendChild(el);
        }
      });
      const sum = box.querySelector(".jt-sum"), tot = blocks.reduce((x, b) => x + b.e - b.s, 0);
      sum.textContent = tot ? `기록 ${tgDur(tot)}` : "05:00 – 다음 날 05:00";
    };
    const cellAt = (ev) => {
      const rc = grid.getBoundingClientRect();
      const cw = (rc.width - 2 - 30) / 6;
      const c = Math.min(5, Math.max(0, Math.floor((ev.clientX - rc.left - 1 - 30) / cw)));
      const r = Math.min(TG_ROWS - 1, Math.max(0, Math.floor((ev.clientY - rc.top - 1) / TG_ROW_H)));
      return r * 6 + c;
    };
    const commit = () => {
      const keep = blocks.filter((b) => b.e > b.s).map(({ id, key: k, title, color, s, e }) => ({ id, key: k, title, color, s, e }));
      if (key !== jDate) return;
      updateEntry({ tt: keep });
      renderJCal();
    };
    // free [s, e) — only blocks of `k` (or every block when k is null, for the eraser)
    const carve = (s, e, keep, k = null) => {
      const out = [];
      blocks.forEach((b) => {
        if (b === keep || b.e <= s || b.s >= e || (k && b.key !== k)) return out.push(b);
        if (b.s < s) out.push({ ...b, e: s });
        if (b.e > e) out.push({ ...b, id: b.s < s ? uid() : b.id, s: e });
      });
      blocks = out;
    };
    // touching or overlapping blocks of the same item become one; different items may overlap freely
    const merge = () => {
      blocks.sort((a, b) => a.s - b.s);
      const out = [];
      blocks.forEach((b) => {
        const l = [...out].reverse().find((x) => x.key === b.key);
        if (l && l.e >= b.s) { l.e = Math.max(l.e, b.e); if (tgSel === b.id) tgSel = l.id; } else out.push(b);
      });
      blocks = out;
    };
    const showTip = (ev, s, e) => {
      const rc = grid.getBoundingClientRect();
      tip.style.display = "block";
      tip.style.left = ev.clientX - rc.left + "px"; tip.style.top = ev.clientY - rc.top + "px";
      tip.textContent = `${tgTime(s)}–${tgTime(e)} (${tgDur(e - s)})`;
    };
    const brushItem = () => jtItems.get(tgBrush);
    grid.addEventListener("contextmenu", (e) => e.preventDefault());
    grid.addEventListener("mousedown", (ev) => {
      if ((ev.button !== 0 && ev.button !== 2) || ev.target.closest(".tg-x, .del-confirm")) return;
      ev.preventDefault();
      const blkEl = ev.target.closest(".tg-blk");
      const start = cellAt(ev);
      const orig = blocks.map((b) => ({ ...b }));
      let mode, target = null, moved = false, grab = 0;
      const hdl = ev.target.closest(".tg-hdl");
      const onBlock = blkEl && blocks.find((b) => b.id === blkEl.dataset.id);
      if (ev.button === 2) mode = "erase";
      else if (onBlock && (hdl || (tgBrush !== "erase" && (!tgBrush || tgBrush === onBlock.key)))) {
        target = onBlock;
        mode = hdl ? (hdl.classList.contains("l") ? "rs-l" : "rs-r") : "move";
        grab = start - target.s;
      } else if (tgBrush === "erase") mode = "erase";
      else if (!tgBrush || !brushItem()) { toast("위의 할 일·일정을 끌어다 놓거나, 눌러서 고른 뒤 칠해 주세요"); return; }
      else mode = "paint";
      const apply = (ev2) => {
        const i = cellAt(ev2);
        blocks = orig.map((b) => ({ ...b }));
        let s, e;
        if (mode === "paint" || mode === "erase") {
          s = Math.min(start, i); e = Math.max(start, i) + 1;
          if (mode === "erase") carve(s, e, null);
          else { const it = brushItem(); blocks.push({ id: "new", key: tgBrush, title: it.title, color: it.color, s, e }); }
        } else {
          const b = blocks.find((x) => x.id === target.id);
          if (mode === "move") { const len = b.e - b.s; b.s = Math.min(TG_N - len, Math.max(0, i - grab)); b.e = b.s + len; }
          if (mode === "rs-l") b.s = Math.min(b.e - 1, Math.max(0, i));
          if (mode === "rs-r") b.e = Math.max(b.s + 1, Math.min(TG_N, i + 1));
          s = b.s; e = b.e;
        }
        if (mode === "erase") tip.style.display = "none"; else showTip(ev2, s, e);
        paintBlocks();
      };
      if (mode === "paint" || mode === "erase") apply(ev);
      const mv = (ev2) => { moved = true; apply(ev2); };
      const up = () => {
        document.removeEventListener("mousemove", mv); document.removeEventListener("mouseup", up);
        tip.style.display = "none";
        if (target && !moved) { tgSel = tgSel === target.id ? null : target.id; blocks = orig; paintBlocks(); return; }
        const nb = blocks.find((b) => b.id === "new");
        if (nb) { nb.id = uid(); tgSel = nb.id; }
        else if (target) tgSel = target.id;
        merge(); commit(); paintBlocks();
      };
      document.addEventListener("mousemove", mv); document.addEventListener("mouseup", up);
    });
    // hover ✕ → [삭제][취소]
    layer.addEventListener("click", (ev) => {
      const x = ev.target.closest(".tg-x");
      if (!x) return;
      const id = x.parentElement.dataset.id;
      armDelete(x, () => { blocks = blocks.filter((b) => b.id !== id); tgSel = null; commit(); paintBlocks(); });
    });
    // a chip dropped on the grid: a block of the item's length at that spot (on top of whatever is there)
    grid.addEventListener("dragover", (ev) => { if (ev.dataTransfer.types.includes("text/jt")) { ev.preventDefault(); grid.classList.add("drop"); } });
    grid.addEventListener("dragleave", () => grid.classList.remove("drop"));
    grid.addEventListener("drop", (ev) => {
      grid.classList.remove("drop");
      const k = ev.dataTransfer.getData("text/jt");
      const it = k && jtItems.get(k);
      if (!it) return;
      ev.preventDefault();
      const s = Math.min(TG_N - 1, cellAt(ev)), e = Math.min(TG_N, s + it.cells);
      const nb = { id: uid(), key: k, title: it.title, color: it.color, s, e };
      blocks.push(nb); tgSel = nb.id;
      merge(); commit(); paintBlocks();
    });
    tgKill = () => {
      if (!box.isConnected || !tgSel || !blocks.some((b) => b.id === tgSel)) return false;
      blocks = blocks.filter((b) => b.id !== tgSel); tgSel = null;
      commit(); paintBlocks();
      return true;
    };
    // rows share the card's height (scrolls only when a row would be shorter than 18px)
    const sc = box.querySelector(".tg-scroll");
    const fit = () => {
      if (!sc.isConnected || !sc.clientHeight) return;
      const h = Math.max(18, Math.floor((sc.clientHeight - 2) / TG_ROWS));
      if (h === TG_ROW_H && grid.style.getPropertyValue("--tgr")) return;
      TG_ROW_H = h;
      grid.style.setProperty("--tgr", h + "px");
      paintBlocks();
    };
    if (tgRO) tgRO.disconnect();
    tgRO = new ResizeObserver(fit);
    tgRO.observe(sc);
    fit();
    paintBlocks();
  }
  function mountProjectCalendar(p, el, scope) {
    const names = scope.flatMap((x) => [x.name, ...(x.aliases || [])]);
    const ids = new Set(scope.map((x) => x.id));
    projCal = new FullCalendar.Calendar(el, {
      locale: "ko",
      initialView: "dayGridMonth",
      initialDate: projCalDate || undefined,
      height: "100%", // fills the card; rows grow with it
      expandRows: true,
      fixedWeekCount: false,
      dayMaxEvents: true,
      displayEventTime: false,
      dayCellContent: (a) => String(a.date.getDate()),
      headerToolbar: { left: "today prev title next", center: "", right: "" }, // [오늘] ‹ 2026년 12월 ›
      buttonText: { today: "오늘" },
      eventOrder: "other,todoLast,start,title",
      events: async (info, ok, fail) => {
        try {
          // to-dos only (no calendar events): every dated to-do is on it; this project's stand out, the rest is faded
          const todos = local.todos.filter((t) => t.due).map((t) => {
            const mine = ids.has(t.projectId), owner = projById(t.projectId);
            return { id: "todo|" + t.id, title: (t.done ? (t.fail ? "☒ " : "☑ ") : "☐ ") + t.title, start: t.due, allDay: true, editable: false,
              classNames: ["todo-ev", t.done ? "done" : "", t.done && t.fail ? "fail" : "", mine ? "pc-mine" : "pc-other"], backgroundColor: "transparent", borderColor: "transparent", textColor: "var(--text)",
              extendedProps: { todoId: t.id, todoLast: 1, other: mine ? 0 : 1, color: owner ? rootOf(owner).color : "var(--text-3)", owner: owner ? owner.name : "" } };
          });
          ok(todos);
        } catch (e) { fail(e); }
      },
      datesSet: (info) => { projCalDate = info.view.currentStart; },
      eventClick: (info) => {
        info.jsEvent.preventDefault();
        const e = info.event;
        if (e.extendedProps.todoId) { const t = local.todos.find((x) => x.id === e.extendedProps.todoId); if (t) openMemo("todo", t); return; }
        openEditor({ ...e.extendedProps, title: e.title, start: e.start, end: e.end || (e.allDay ? addDays(e.start, 1) : new Date(e.start.getTime() + 3600000)), allDay: e.allDay });
      },
      dateClick: (info) => openEditor({ start: info.date, end: addDays(info.date, 1), allDay: true, project: p.name, kind: "todo" }),
      eventDidMount: (arg) => {
        const x = arg.event.extendedProps;
        if (x.todoId) { arg.el.style.setProperty("--c", x.color); arg.el.title = "할 일: " + arg.event.title.slice(2) + (x.other ? `\n📁 ${x.owner || "프로젝트 없음"}` : "") + "\n누르면 할 일 메모가 열려요"; return; }
        arg.el.title = arg.event.title + (x.project ? `\n📁 ${x.project}` : "");
      },
    });
    projCal.render();
  }
  async function eventsWindow() {
    if (eventsCache && Date.now() - eventsCache.at < 120000) return eventsCache.list;
    const t0 = startOfDay(new Date());
    const ids = calendars.map((c) => c.id);
    const list = ids.length ? await listEvents(ids, isoLocal(addDays(t0, -90)), isoLocal(addDays(t0, 365))) : [];
    eventsCache = { at: Date.now(), list };
    return list;
  }
  async function loadProjectEvents(p, ul) {
    try {
      const names = [p, ...descendantsOf(p.id)].flatMap((x) => [x.name, ...(x.aliases || [])]);
      const list = (await eventsWindow()).filter((e) => names.includes(e.project)).sort((a, b) => a.start.localeCompare(b.start));
      if (selProject !== p.id) return;
      ul.innerHTML = "";
      if (!list.length) {
        ul.innerHTML = '<li class="muted">연결된 일정이 없어요.<br>일정 편집 창의 ‘프로젝트’ 칸에 이 프로젝트를 고르면 여기에 모여요.</li>';
        return;
      }
      const now = new Date();
      list.forEach((e) => {
        const s = new Date(e.allDay ? e.start + "T00:00" : e.start);
        const endD = new Date(e.allDay ? e.end + "T00:00" : e.end);
        const li = document.createElement("li");
        li.className = "ev-row" + (endD < now ? " past" : "");
        li.style.setProperty("--c", colorOf(e));
        li.innerHTML = `<span class="ev-date">${s.getMonth() + 1}/${s.getDate()} (${DOW[s.getDay()]})</span><span class="ev-time">${e.allDay ? "종일" : fmtTime(e.start)}</span><span class="ev-title"></span>`;
        li.querySelector(".ev-title").textContent = e.title;
        li.onclick = () => openEditor({ ...e, start: s, end: endD });
        ul.appendChild(li);
      });
      const firstUpcoming = ul.querySelector(".ev-row:not(.past)");
      if (firstUpcoming) firstUpcoming.scrollIntoView({ block: "nearest" });
    } catch (e) {
      ul.innerHTML = `<li class="muted">일정을 불러오지 못했어요: ${esc(e.message)}</li>`;
    }
  }

  /* ---------- journal (date follows the sidebar mini calendar) ---------- */
  // past midnight: if today was showing, move on to the new day; a day picked by hand stays
  let lastToday = todayStr();
  setInterval(() => {
    const t = todayStr();
    if (t === lastToday) return;
    const follow = jDate === lastToday;
    lastToday = t;
    if (follow) { jDate = t; const m = parseDay(t); m.setDate(1); miniMonth = m; }
    if (tab === "journal") renderJournal(); else if (typeof renderMini === "function") renderMini();
  }, 30000);
  function setJDate(d) {
    flush("journal"); flush("expenses");
    jDate = d;
    const m = parseDay(d); m.setDate(1);
    miniMonth = m; // app.js mini calendar
    renderJournal();
  }
  // 기록 = 📔 diary | 💰 ledger, sharing one date
  // 자산 is off the screen (its data stays in the data folder)
  let jMode = ["money", "routine"].includes(store("jMode")) ? store("jMode") : "diary";
  function setJMode(m) {
    if (m === jMode) return;
    flush("journal"); flush("expenses");
    smooth(() => { jMode = m; store("jMode", m); renderJournal(); });
  }
  function renderJHead() {
    const d = parseDay(jDate);
    if (jMode === "routine") {
      const w = rtWeek(jDate), a = parseDay(w[0]), b = parseDay(w[6]);
      $("jTitle").textContent = `${a.getMonth() + 1}월 ${a.getDate()}일 – ${a.getMonth() === b.getMonth() ? "" : `${b.getMonth() + 1}월 `}${b.getDate()}일`;
      $("jTitle").title = `${a.getFullYear()}년`;
      $("jPrev").setAttribute("aria-label", "지난주"); $("jNext").setAttribute("aria-label", "다음 주");
      return;
    }
    if (jMode === "assets" || jMode === "money" || (jMode === "diary" && jView === "month")) {
      $("jTitle").textContent = `${d.getFullYear()}년 ${d.getMonth() + 1}월`;
      $("jTitle").title = "";
      $("jPrev").setAttribute("aria-label", "지난달"); $("jNext").setAttribute("aria-label", "다음 달");
      return;
    }
    $("jPrev").setAttribute("aria-label", "전날"); $("jNext").setAttribute("aria-label", "다음날");
    $("jTitle").textContent = `${d.getMonth() + 1}월 ${d.getDate()}일 ${DOW[d.getDay()]}요일`;
    $("jTitle").title = `${d.getFullYear()}년`;
  }
  function renderJournal() {
    if (tab !== "journal") return;
    document.querySelectorAll("#jMode button").forEach((b) => b.classList.toggle("active", b.dataset.m === jMode));
    const month = jMode === "diary" && jView === "month";
    $("jDiary").classList.toggle("hidden", jMode !== "diary" || month);
    $("jMonthView").classList.toggle("hidden", !month);
    $("jMonthBtn").classList.toggle("hidden", jMode !== "diary");
    $("jMonthBtn").classList.toggle("active", month);
    $("jRoutine").classList.toggle("hidden", jMode !== "routine");
    if (jMode === "routine") {
      $("jLedger").classList.add("hidden"); $("jAssets").classList.add("hidden"); $("jSaved").classList.add("hidden");
      $("jSettingsBtn").title = "설정 (루틴)";
      renderJCal(); renderJHead(); renderRoutines();
      return;
    }
    if (month) {
      $("jLedger").classList.add("hidden"); $("jAssets").classList.add("hidden");
      $("jSaved").classList.add("hidden");
      renderJCal(); renderJHead(); renderMonthView();
      return;
    }
    $("jLedger").classList.toggle("hidden", jMode !== "money");
    $("jAssets").classList.toggle("hidden", jMode !== "assets");
    $("jSaved").classList.toggle("hidden", jMode === "money");
    $("jSettingsBtn").title = jMode === "assets" ? "자산 입력 (잔액 · 계좌 · 목표)" : jMode === "diary" ? "설정 (일기 칸)" : "설정 (결제 수단 · 지출 분류)";
    renderJCal();
    renderJHead();
    if (jMode === "diary") renderJEntry();
    else if (jMode === "assets") {
      const last = lastSnapDate();
      $("jSaved").textContent = last ? `마지막 잔액 업데이트 ${mdOf(last)}` : "잔액 기록 없음";
      renderAssets();
    } else { renderSpend(); renderMoney(); }
  }
  function renderJCal() { if (typeof renderMini === "function") renderMini(); }
  // emotions of the day: several can be picked, the first one is the "main" emotion
  const MOOD_COLORS = [["red", "#f2575c", "빨강", "Angry"], ["orange", "#f5913e", "주황", "Anxious"], ["yellow", "#f2c94c", "노랑", "Joyful"], ["green", "#3ecf8e", "초록", "Annoyed"], ["blue", "#4f8cff", "파랑", "Sad"], ["purple", "#a78bfa", "보라", "Timid"], ["gray", "#7d8696", "회색", "Neutral"]];
  const LEGACY_MOOD = { great: "green", good: "blue", ok: "yellow", tired: "orange", sad: "purple" };
  const moodDef = (k) => MOOD_COLORS.find((x) => x[0] === k);
  function moodColor(key) { const m = moodDef(LEGACY_MOOD[key] || key); return m ? m[1] : null; }
  function moodsOf(e) {
    if (!e) return [];
    const list = Array.isArray(e.moods) ? e.moods : e.mood ? [LEGACY_MOOD[e.mood] || e.mood] : [];
    return list.filter((k, i) => moodDef(k) && list.indexOf(k) === i);
  }
  function miniInfo(key) {
    if (((tab === "calendar" && calMemoOn) || tab === "memo") && ready) return memoMiniInfo(key);
    if (tab === "projects") return pjDay ? { sel: key === pjDay, has: false, spent: false, color: null, tip: "" } : null;
    if (tab !== "journal") return null;
    const e = local.journal[key];
    const d = parseDay(key), md = `${d.getMonth() + 1}/${d.getDate()}`;
    if (jMode === "routine") {
      const n = local.routines.filter((r) => rtDone(r, key)).length;
      return { sel: rtWeek(jDate).includes(key), has: false, spent: n > 0, color: null, tip: n ? `${md} · 루틴 ${n}개 완료` : "" };
    }
    if (jMode !== "diary") {
      const v = sumOf(local.expenses.filter((x) => x.date === key));
      return { sel: key === jDate, has: false, spent: v > 0, color: null, tip: v ? `${md} · ${won(v)}` : "" };
    }
    const ms = moodsOf(e), line = e && (e.line || "").trim();
    return {
      sel: key === jDate, has: !!(e && !entryEmpty(e)), spent: false, diary: true,
      color: ms.length ? moodColor(ms[0]) : null, cond: (e && e.cond) || 0,
      tip: [ms.length ? `${md} · ${ms.map((k, i) => (i ? "" : "★") + moodDef(k)[3]).join(", ")}` : line ? md : "", line ? `“${line}”${(e.from || "").trim() ? ` — ${e.from.trim()}` : ""}` : "", (e && (e.song || "").trim()) ? `🎵 ${e.song.trim()}${(e.songFrom || "").trim() ? ` — ${e.songFrom.trim()}` : ""}` : ""].filter(Boolean).join("\n"),
    };
  }
  /* ---------- money: spending and income (stored only in this app) ---------- */
  const won = (n) => `${Math.round(n).toLocaleString("ko-KR")}원`;
  const cardList = () => local.settings.cards;
  const cardById = (id) => cardList().find((c) => c.id === id);
  const expCatById = (id) => local.settings.expCats.find((c) => c.id === id);
  let lastCard = store("lastCard") || "";
  let lastExpCat = "";
  const isIn = (x) => x.kind === "in";
  // spending only (income is never part of the spending totals / charts)
  const sumOf = (list) => list.reduce((a, x) => a + (isIn(x) ? 0 : x.amount || 0), 0);
  // amount text: "9000", "9,000", "1.2만", "4천원"
  function parseAmount(text) {
    const m = String(text || "").trim().match(/^([0-9][0-9,]*(?:\.[0-9]+)?)\s*(만|천)?\s*원?$/);
    if (!m) return null;
    let n = parseFloat(m[1].replace(/,/g, ""));
    if (m[2] === "만") n *= 10000;
    if (m[2] === "천") n *= 1000;
    n = Math.round(n);
    return n > 0 ? n : null;
  }
  // one-line entry: "점심 9000", "9,000 점심", "택시 1.2만", "커피 4천원"
  function parseSpend(text) {
    const amt = "([0-9][0-9,]*(?:\\.[0-9]+)?)\\s*(만|천)?\\s*원?";
    let m = text.match(new RegExp(`^(.*?)\\s*${amt}\\s*$`)), title, num, unit;
    if (m && m[2]) { title = m[1]; num = m[2]; unit = m[3]; }
    else if ((m = text.match(new RegExp(`^${amt}\\s+(.+)$`)))) { num = m[1]; unit = m[2]; title = m[3]; }
    else return null;
    const amount = parseAmount(num + (unit || ""));
    if (!amount) return null;
    return { title: (title || "").trim(), amount };
  }
  function cardPicker(value, onChange, cls = "") {
    const list = cardList().filter((c) => !c.deleted || c.id === value);
    return dropdown({
      value: value || "", cls: "small card-pick " + cls, title: "결제 수단",
      options: [{ value: "", label: "결제 수단 없음", short: "결제 수단" },
        ...list.map((c) => ({ value: c.id, label: `${c.name}${c.deleted ? " (삭제됨)" : ""}`, short: c.name, color: c.color, muted: c.deleted }))],
      footer: { label: "⚙ 결제 수단 편집", onClick: () => openSettings("money") },
      onChange,
    });
  }
  function expCatPicker(value, onChange) {
    const list = local.settings.expCats.filter((c) => !c.deleted || c.id === value);
    return dropdown({
      value: value || "", cls: "cat-pick", title: "분류",
      options: [{ value: "", label: "분류 없음", short: "분류" },
        ...list.map((c) => ({ value: c.id, label: c.deleted ? `${c.name} (삭제됨)` : c.name, short: c.name, color: c.color, muted: c.deleted }))],
      footer: { label: "⚙ 분류 편집", onClick: () => openSettings("expcat") },
      onChange,
    });
  }
  function byCard(list) {
    const out = new Map();
    list.filter((x) => !isIn(x)).forEach((x) => out.set(x.cardId || "", (out.get(x.cardId || "") || 0) + x.amount));
    return [...out.entries()].sort((a, b) => b[1] - a[1]);
  }
  // live thousands separators while typing ("50000" → "50,000"); "1.2만" style input is left alone
  function liveCommas(input) {
    input.addEventListener("input", (e) => {
      if (e.isComposing) return;
      const v = input.value, pos = input.selectionStart ?? v.length;
      const keep = v.slice(0, pos).replace(/,/g, "").length;
      const out = v.replace(/[\d,]+(\.\d*)?/g, (tok) => {
        const digits = tok.replace(/,/g, "");
        return tok.includes(".") || digits.length < 4 || !/^\d+$/.test(digits) ? tok : Number(digits).toLocaleString("ko-KR");
      });
      if (out === v) return;
      input.value = out;
      let i = 0, n = 0;
      while (i < out.length && n < keep) { if (out[i] !== ",") n++; i++; }
      input.setSelectionRange(i, i);
    });
  }
  let entryKind = "out"; // the entry line adds spending or income
  let shownKind = entryKind; // which side the 지출 | 수입 highlight was last drawn on
  function refreshLedger() { renderSpend(); renderMoney(); renderJCal(); }
  function renderSpend() {
    const box = $("jSpend");
    // titles auto-filled with "지출" in earlier versions become empty, so the hint shows instead
    let fixed = false;
    local.expenses.forEach((x) => { if (x.title === "지출") { x.title = ""; fixed = true; } });
    if (fixed) persist("expenses");
    const day = local.expenses.filter((x) => x.date === jDate).sort((a, b) => a.created.localeCompare(b.created));
    const isToday = jDate === todayStr();
    const inSum = day.filter(isIn).reduce((a, x) => a + x.amount, 0);
    // top half: totals, [지출|수입] + pickers, one big input · bottom half: the day's list (scrolls)
    box.innerHTML = `<div class="js-entry">
        <div class="js-head"><span class="panel-title">${isToday ? "오늘" : "이날"} 쓴 돈</span><b class="js-total">${won(sumOf(day))}</b><span class="js-cards"></span>${inSum ? `<span class="js-in-sum">수입 +${won(inSum)}</span>` : ""}</div>
        <form class="js-add${entryKind === "in" ? " is-in" : ""}">
          <div class="js-opts"><div class="js-toggle${shownKind === "in" ? " in" : ""}" title="지출 ⇄ 수입 (Tab으로 고르고 Space · ← →로 바꾸기)"><i class="jt-thumb"></i><button type="button" data-k="out">지출</button><button type="button" data-k="in">수입</button></div></div>
          <div class="js-quick"><button type="button" data-add="1000">+1천</button><button type="button" data-add="5000">+5천</button><button type="button" data-add="10000">+1만</button><button type="button" data-add="50000">+5만</button></div><div class="js-line"><input class="js-amt-in" inputmode="decimal" placeholder="금액" maxlength="20" autocomplete="off"><input class="js-input" placeholder="${entryKind === "in" ? "상세 수입처를 기록해요" : "상세 지출처를 기록해요"}" maxlength="80" autocomplete="off"></div>
        </form>
      </div><ul class="js-list"></ul>`;
    const chips = box.querySelector(".js-cards");
    byCard(day).forEach(([id, amt]) => {
      const c = cardById(id);
      chips.insertAdjacentHTML("beforeend", `<span class="js-chip" style="--c:${c ? c.color : "var(--text-3)"}">${esc(c ? c.name : "미지정")} ${won(amt)}</span>`);
    });
    const form = box.querySelector(".js-add"), opts = form.querySelector(".js-opts");
    // [지출 ⬤○ 수입] one switch: click / Space flips it, ← → pick a side; from the keyboard the focus stays on it
    // [지출 | 수입] in one card; the highlight slides across like a toggle (drawn at the old side, then moved)
    const tg = form.querySelector(".js-toggle");
    if (shownKind !== entryKind) requestAnimationFrame(() => requestAnimationFrame(() => tg.classList.toggle("in", entryKind === "in")));
    shownKind = entryKind;
    tg.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.k === entryKind));
    const setKind = (k, byKey) => {
      if (k === entryKind) return;
      entryKind = k; renderSpend();
      if (window.phoneRefreshAdd) phoneRefreshAdd();
      const root = document.querySelector(".ph-add-body .js-add") || $("jSpend").querySelector(".js-add");
      if (root) (byKey ? root.querySelector(`.js-toggle [data-k="${k}"]`) : root.querySelector(".js-amt-in")).focus();
    };
    tg.querySelectorAll("button").forEach((b) => { b.onclick = (e) => setKind(b.dataset.k, e.detail === 0); });
    tg.onkeydown = (e) => {
      if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); setKind("out", true); }
      if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); setKind("in", true); }
    };
    if (lastCard && !(cardById(lastCard) && !cardById(lastCard).deleted)) lastCard = "";
    if (!lastCard) lastCard = (cardList().find((c) => !c.deleted) || {}).id || "";
    if (entryKind === "out") {
      opts.appendChild(expCatPicker(lastExpCat, (v) => { lastExpCat = v; }));
      opts.appendChild(cardPicker(lastCard, (v) => { lastCard = v; store("lastCard", v); }));
    } else opts.insertAdjacentHTML("beforeend", '<span class="muted js-in-note">수입은 분류·결제 수단 없이 저장돼요</span>');
    liveCommas(form.querySelector(".js-input"));
    liveCommas(form.querySelector(".js-amt-in"));
    // phone sheet: +1천 · +5천 · +1만 · +5만 add to the amount
    form.querySelectorAll(".js-quick button").forEach((q) => (q.onclick = () => {
      const a = form.querySelector(".js-amt-in");
      const now = parseAmount(a.value.replace(/[,\s원]/g, "")) || 0;
      a.value = (now + Number(q.dataset.add)).toLocaleString("ko-KR");
    }));
    // [금액 | 지출처] in one box; the old one-line way ("점심 9000" in the 지출처 box) still works
    form.onsubmit = (e) => {
      e.preventDefault();
      const input = form.querySelector(".js-input"), amtIn = form.querySelector(".js-amt-in");
      let parsed;
      if (amtIn.value.trim()) {
        const a = parseAmount(amtIn.value.replace(/[,\s원]/g, ""));
        if (!a) { toast("금액은 숫자로 적어 주세요. 예: 9000 · 4천 · 1.2만", true); amtIn.focus(); return; }
        parsed = { title: input.value.trim(), amount: a };
      } else {
        parsed = parseSpend(input.value.trim());
        if (!parsed) { if (input.value.trim()) toast("금액을 적어 주세요", true); amtIn.focus(); return; }
      }
      const item = { id: uid(), date: jDate, ...parsed, cardId: null, catId: null, created: new Date().toISOString() };
      if (entryKind === "in") item.kind = "in";
      else { item.cardId = lastCard || null; item.catId = lastExpCat || null; }
      local.expenses.push(item);
      persist("expenses");
      refreshLedger();
      (document.querySelector(".ph-add-body .js-amt-in") || $("jSpend").querySelector(".js-amt-in")).focus();
    };
    // rows: [badge] amount title ……… [category] [payment] [✕ on hover]
    const ul = box.querySelector(".js-list");
    ul.style.display = day.length ? "" : "none"; // nothing spent today: no empty line under the add button
    day.forEach((x) => {
      const inc = isIn(x);
      const li = document.createElement("li");
      li.className = "js-row" + (inc ? " income" : "");
      li.innerHTML = `<span class="js-badge ${inc ? "in" : "out"}" title="${inc ? "수입 (지출 합계에는 들어가지 않아요)" : "지출"}">${inc ? "수입" : "지출"}</span>
        <span class="js-amtw">${inc ? "<i>+</i>" : ""}<input class="js-amt" inputmode="numeric"></span>
        <input class="js-title" maxlength="60"><span class="js-cat"></span><span class="js-card"></span><span class="js-x-slot"><button type="button" class="js-x" title="삭제">✕</button></span>`;
      if (!inc) {
        li.querySelector(".js-cat").appendChild(expCatPicker(x.catId, (v) => { x.catId = v || null; persist("expenses"); renderMoney(); }));
        li.querySelector(".js-card").appendChild(cardPicker(x.cardId, (v) => { x.cardId = v || null; persist("expenses"); renderSpend(); renderMoney(); }, "row"));
      }
      const t = li.querySelector(".js-title"), a = li.querySelector(".js-amt");
      t.placeholder = inc ? "수입 내역을 작성하세요." : "지출 내역을 작성하세요.";
      t.value = x.title || ""; a.value = x.amount.toLocaleString("ko-KR");
      t.onchange = () => { x.title = t.value.trim(); t.value = x.title; persist("expenses"); renderMoney(); };
      liveCommas(a);
      a.onchange = () => { const n = parseAmount(a.value); if (n) { x.amount = n; persist("expenses"); refreshLedger(); } else a.value = x.amount.toLocaleString("ko-KR"); };
      [t, a].forEach((el) => (el.onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) el.blur(); }));
      const del = li.querySelector(".js-x");
      del.onclick = () => armDelete(del, () => {
        local.expenses = local.expenses.filter((y) => y !== x);
        persist("expenses"); refreshLedger();
      });
      ul.appendChild(li);
    });
    fadeScroll(ul);
  }
  // cumulative spending by day of month: this month vs last month vs the average of past months
  // the trend card follows the payment pick without redrawing the rest of 가계부
  function redrawTrend() {
    const host = document.querySelector("#page-journal .jm-trend");
    if (!host) return;
    const d = parseDay(jDate);
    host.innerHTML = "";
    host.appendChild(trendChart(d.getFullYear(), d.getMonth()));
  }
  function trendChart(y, m) {
    const wrap = document.createElement("div");
    wrap.className = "trend";
    const key = (yy, mm) => `${yy}-${String(mm + 1).padStart(2, "0")}`;
    const dim = (yy, mm) => new Date(yy, mm + 1, 0).getDate();
    // a payment method picked above the month calendar: its spending only (전체 = every method)
    const tc = calCard && cardById(calCard);
    const outs = local.expenses.filter((x) => !isIn(x) && (!tc || x.cardId === calCard));
    const cum = (yy, mm, upto) => {
      const k = key(yy, mm), per = new Array(32).fill(0);
      outs.forEach((x) => { if (x.date.startsWith(k)) per[Number(x.date.slice(8, 10))] += x.amount; });
      const out = []; let s = 0;
      for (let d = 1; d <= 31; d++) { s += d <= dim(yy, mm) ? per[d] : 0; out.push(s); }
      return upto ? out.slice(0, upto) : out;
    };
    const N = dim(y, m);
    const now = new Date(), curKey = key(y, m), nowKey = key(now.getFullYear(), now.getMonth());
    const upto = curKey === nowKey ? now.getDate() : curKey < nowKey ? N : 0;
    const cur = upto ? cum(y, m, upto) : [];
    const pm = new Date(y, m - 1, 1);
    const hasMonth = (yy, mm) => outs.some((x) => x.date.startsWith(key(yy, mm)));
    const prev = hasMonth(pm.getFullYear(), pm.getMonth()) ? cum(pm.getFullYear(), pm.getMonth()).slice(0, N) : null;
    const pastKeys = [...new Set(outs.map((x) => x.date.slice(0, 7)))].filter((k) => k < curKey);
    let avg = null;
    if (pastKeys.length) {
      avg = new Array(N).fill(0);
      pastKeys.forEach((k) => { const c = cum(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 1); for (let i = 0; i < N; i++) avg[i] += c[i] / pastKeys.length; });
    }
    const W = 260, H = 118, L = 4, R = 4, T = 10, B = 18;
    const max = Math.max(1, ...cur, ...(prev || []), ...(avg || []));
    const X = (i) => L + (i / Math.max(1, N - 1)) * (W - L - R);
    const Y = (v) => T + (1 - v / max) * (H - T - B);
    const path = (arr) => arr.map((v, i) => `${i ? "L" : "M"}${X(i).toFixed(1)} ${Y(v).toFixed(1)}`).join("");
    const ticks = [1, 10, 20, N].map((d) => `<text x="${X(d - 1)}" y="${H - 4}" text-anchor="${d === 1 ? "start" : d === N ? "end" : "middle"}">${d}일</text>`).join("");
    const grid = [0.5, 1].map((f) => `<line class="tg" x1="${L}" x2="${W - R}" y1="${Y(max * f)}" y2="${Y(max * f)}"/>`).join("");
    const last = cur.length ? `<circle class="t-dot" cx="${X(cur.length - 1)}" cy="${Y(cur[cur.length - 1])}" r="3.5"/>` : "";
    wrap.innerHTML = `<div class="trend-head"><span>누적 지출 추세${tc ? ` <em class="sm-card" style="--c:${tc.color}"><i></i>${esc(tc.name)}</em>` : ""}</span><b>${cur.length ? won(cur[cur.length - 1]) : ""}</b></div>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="trend-svg">
        ${grid}<line class="tg base" x1="${L}" x2="${W - R}" y1="${Y(0)}" y2="${Y(0)}"/>
        ${avg ? `<path class="l-avg" d="${path(avg)}"/>` : ""}
        ${prev ? `<path class="l-prev" d="${path(prev)}"/>` : ""}
        ${cur.length ? `<path class="l-cur" d="${path(cur)}"/>` : ""}${last}
        <line class="t-hover hidden" y1="${T}" y2="${H - B}"/>${ticks}
        <rect class="t-hit" x="0" y="0" width="${W}" height="${H}"/>
      </svg>
      <div class="trend-tip"></div>
      <div class="trend-legend"><span class="k-cur">이번 달</span>${prev ? '<span class="k-prev">지난달</span>' : ""}${avg ? '<span class="k-avg">평균</span>' : ""}</div>`;
    const svg = wrap.querySelector("svg"), hl = wrap.querySelector(".t-hover"), tip = wrap.querySelector(".trend-tip");
    const show = (i) => {
      if (i === null) { hl.classList.add("hidden"); tip.textContent = ""; return; }
      hl.classList.remove("hidden"); hl.setAttribute("x1", X(i)); hl.setAttribute("x2", X(i));
      const parts = [`${i + 1}일`];
      if (i < cur.length) parts.push(`이번 달 ${won(cur[i])}`);
      if (prev) parts.push(`지난달 ${won(prev[i])}`);
      if (avg) parts.push(`평균 ${won(avg[i])}`);
      tip.textContent = parts.join(" · ");
    };
    svg.addEventListener("mousemove", (e) => {
      const r = svg.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * W;
      show(Math.max(0, Math.min(N - 1, Math.round(((x - L) / (W - L - R)) * (N - 1)))));
    });
    svg.addEventListener("mouseleave", () => show(null));
    return wrap;
  }
  // donut / pie chart with a hover-linked legend
  function donutChart(parts, { size = 156, thick = 24, pie = false, center, sub } = {}) {
    const wrap = document.createElement("div");
    wrap.className = "donut" + (pie ? " pie" : "");
    const total = parts.reduce((a, p) => a + p.value, 0);
    const r = pie ? size / 4 : (size - thick) / 2, sw = pie ? size / 2 : thick;
    const C = 2 * Math.PI * r, gap = parts.length > 1 && !pie ? 2 : 0;
    let acc = 0, segs = "";
    parts.forEach((p, i) => {
      const len = total ? (p.value / total) * C : 0;
      segs += `<circle class="seg" data-i="${i}" r="${r}" cx="${size / 2}" cy="${size / 2}" fill="none" stroke="${p.color}" stroke-width="${sw}" stroke-dasharray="${Math.max(0, len - gap)} ${C}" stroke-dashoffset="${-acc}"/>`;
      acc += len;
    });
    wrap.innerHTML = `<div class="donut-fig" style="width:${size}px;height:${size}px">
        <svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><g transform="rotate(-90 ${size / 2} ${size / 2})">
          <circle r="${r}" cx="${size / 2}" cy="${size / 2}" fill="none" stroke="var(--line-soft)" stroke-width="${sw}"/>${segs}</g></svg>
        ${pie ? "" : '<div class="donut-center"><b></b><span></span></div>'}
      </div><ul class="donut-legend"></ul>`;
    const cb = wrap.querySelector(".donut-center b"), cs = wrap.querySelector(".donut-center span");
    const setCenter = (v, s) => { if (cb) { cb.textContent = v; cs.textContent = s; } };
    setCenter(center, sub);
    const ul = wrap.querySelector(".donut-legend");
    parts.forEach((p, i) => {
      const li = document.createElement("li");
      li.dataset.i = i;
      li.style.setProperty("--c", p.color);
      li.innerHTML = `<span class="lg-dot"></span><span class="lg-name"></span><span class="lg-amt">${won(p.value)}</span><span class="lg-pct">${total ? Math.round((p.value / total) * 100) : 0}%</span>`;
      li.querySelector(".lg-name").textContent = p.label;
      ul.appendChild(li);
    });
    const hl = (i) => {
      wrap.classList.toggle("hovering", i !== null);
      wrap.querySelectorAll("[data-i]").forEach((el) => el.classList.toggle("hl", el.dataset.i === String(i)));
      if (i === null) setCenter(center, sub);
      else setCenter(won(parts[i].value), `${parts[i].label} · ${Math.round((parts[i].value / total) * 100)}%`);
    };
    wrap.querySelectorAll("[data-i]").forEach((el) => {
      el.addEventListener("mouseenter", () => hl(Number(el.dataset.i)));
      el.addEventListener("mouseleave", () => hl(null));
    });
    return wrap;
  }
  // one donut for the month: by category or by payment method (choice is remembered)
  let moneyChart = store("moneyChart") === "card" ? "card" : "cat";
  function renderMoney() {
    const box = $("jMoney");
    const d = parseDay(jDate), y = d.getFullYear(), m = d.getMonth();
    const mKey = `${y}-${String(m + 1).padStart(2, "0")}`;
    const pm = new Date(y, m - 1, 1), pKey = `${pm.getFullYear()}-${String(pm.getMonth() + 1).padStart(2, "0")}`;
    const month = local.expenses.filter((x) => x.date.startsWith(mKey));
    const total = sumOf(month), prev = sumOf(local.expenses.filter((x) => x.date.startsWith(pKey)));
    const diff = prev ? Math.round(((total - prev) / prev) * 100) : null;
    box.innerHTML = `<div class="jm-trend"></div>
      <div class="jm-head"><span class="panel-title">${y !== new Date().getFullYear() ? `${y}년 ` : ""}${m + 1}월 지출</span>
        <span class="segmented jm-seg"><button type="button" data-v="cat">분류별</button><button type="button" data-v="card">결제 수단별</button></span></div>
      <div class="jm-cat"></div>
      <div class="jm-sub">${diff === null ? "지난달 기록 없음" : `지난달 ${won(prev)} 대비 <span class="${diff > 0 ? "up" : "down"}">${diff > 0 ? "▲" : "▼"} ${Math.abs(diff)}%</span>`}</div>`;
    box.querySelector(".jm-trend").appendChild(trendChart(y, m));
    let parts;
    if (moneyChart === "card") {
      parts = byCard(month).map(([id, v]) => {
        const c = cardById(id);
        return { label: c ? `${c.name}${c.type ? ` (${CARD_TYPES[c.type]})` : ""}` : "미지정", color: c ? c.color : "#8a94a8", value: v };
      });
    } else {
      const catMap = new Map();
      month.filter((x) => !isIn(x)).forEach((x) => catMap.set(x.catId || "", (catMap.get(x.catId || "") || 0) + x.amount));
      parts = [...catMap.entries()].sort((a, b) => b[1] - a[1]).map(([id, v]) => {
        const c = expCatById(id);
        return { label: c ? c.name : "분류 없음", color: c ? c.color : "#8a94a8", value: v };
      });
    }
    box.querySelector(".jm-cat").appendChild(donutChart(parts, { center: won(total), sub: total ? "이번 달 총 지출" : "이번 달 지출 없음" }));
    box.querySelectorAll(".jm-seg button").forEach((b) => {
      b.classList.toggle("active", b.dataset.v === moneyChart);
      b.onclick = () => { if (moneyChart === b.dataset.v) return; moneyChart = b.dataset.v; store("moneyChart", moneyChart); renderMoney(); };
    });
    renderMonthCal();
    renderSummary();
  }
  // top-right card: this month's income / spending / balance, budget progress, last 5 entries
  function renderSummary() {
    const box = $("jSummary");
    if (!box || jMode !== "money") return;
    const d = parseDay(jDate), y = d.getFullYear(), m = d.getMonth();
    const pre = `${y}-${pad(m + 1)}`;
    const all = local.expenses.filter((x) => x.date.startsWith(pre));
    const cc = calCard && cardById(calCard);
    // a payment method picked in the month calendar: its spending only
    const month = cc ? all.filter((x) => !isIn(x) && x.cardId === calCard) : all;
    const out = sumOf(month), inn = all.filter(isIn).reduce((a, x) => a + x.amount, 0), left = inn - out;
    const budget = Number(local.settings.budget) || 0;
    const days = new Date(y, m + 1, 0).getDate();
    const now = new Date(), curKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
    const daysLeft = pre === curKey ? days - now.getDate() + 1 : pre > curKey ? days : 0;
    box.innerHTML = `<div class="sm-stats">
        <div class="sm-stat in"><span>수입</span><b>${won(inn)}</b></div>
        <div class="sm-stat out"><span>지출${cc ? ` <em class="sm-card" style="--c:${cc.color}"><i></i>${esc(cc.name)}</em>` : ""}</span><b>${won(out)}</b></div>
        <div class="sm-stat left${left < 0 ? " neg" : ""}"><span>남은 돈</span><b>${left < 0 ? "−" : ""}${won(Math.abs(left))}</b></div>
      </div>
      <div class="sm-budget"></div>
      <div class="sm-recent"><div class="sm-title">최근 내역${cc ? ` · ${esc(cc.name)}` : ""}</div><ul></ul></div>`;
    const bx = box.querySelector(".sm-budget");
    if (budget) {
      // a payment method picked in the month calendar: the budget is measured against its spending only
      const used = cc ? out : sumOf(all);
      const pct = Math.round((used / budget) * 100), rest = budget - used;
      const cls = pct >= 100 ? "over" : pct >= 80 ? "warn" : "";
      const note = rest < 0 ? `예산을 ${won(-rest)} 넘었어요`
        : daysLeft ? `남은 ${daysLeft}일 동안 하루 ${won(Math.floor(rest / daysLeft))}까지 쓸 수 있어요` : `예산보다 ${won(rest)} 덜 썼어요`;
      bx.innerHTML = `<div class="sm-bhead"><span>예산 ${won(budget)} 중 ${cc ? `${esc(cc.name)} ` : ""}${won(used)} 사용</span><b class="${cls}">${pct}%</b></div>
        <div class="sm-bar ${cls}"><i style="width:${Math.min(100, pct)}%${cc ? `;background:${cc.color}` : ""}"></i></div>
        <div class="sm-note"><span>${note}</span><button type="button" class="link-btn sm-edit">예산 바꾸기</button></div>`;
      bx.querySelector(".sm-edit").onclick = () => openSettings("budget");
    } else {
      bx.innerHTML = '<button type="button" class="sm-set">＋ 한 달 예산 정하기</button>';
      bx.querySelector(".sm-set").onclick = () => openSettings("budget");
    }
    const ul = box.querySelector(".sm-recent ul");
    const recent = [...month].sort((a, b) => b.date.localeCompare(a.date) || b.created.localeCompare(a.created)).slice(0, 5);
    if (!recent.length) ul.innerHTML = '<li class="muted">이번 달 기록이 없어요</li>';
    recent.forEach((x) => {
      const li = document.createElement("li");
      const dd = parseDay(x.date);
      li.innerHTML = `<span class="d">${dd.getMonth() + 1}/${dd.getDate()}</span><span class="t${x.title ? "" : " none"}"></span><b class="${isIn(x) ? "in" : ""}">${isIn(x) ? "+" : ""}${x.amount.toLocaleString("ko-KR")}</b>`;
      li.querySelector(".t").textContent = x.title || "내역 없음";
      li.title = "누르면 그날로 이동해요";
      li.onclick = () => setJDate(x.date);
      ul.appendChild(li);
    });
  }
  /* ---------- assets: balances typed in by hand, linked to the ledger (stored only in this app) ---------- */
  const ASSET_TYPES = [
    { id: "bank", name: "입출금", color: "#4f8cff", hint: "가계부 지출 자동 반영" },
    { id: "saving", name: "예·적금", color: "#3ecf8e", hint: "" },
    { id: "invest", name: "투자", color: "#a78bfa", hint: "평가액 기준" },
    { id: "debt", name: "부채", color: "#f2667a", hint: "남은 금액" },
  ];
  const aType = (id) => ASSET_TYPES.find((t) => t.id === id) || ASSET_TYPES[0];
  const accList = () => local.assets.accounts.filter((a) => !a.deleted);
  const accById = (id) => local.assets.accounts.find((a) => a.id === id);
  const mdOf = (k) => { const d = parseDay(k); return `${d.getMonth() + 1}/${d.getDate()}`; };
  const swon = (n) => (n < 0 ? "−" : "") + won(Math.abs(n));
  const pwon = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + won(Math.abs(n));
  const lastSnapDate = () => local.assets.snaps.reduce((a, s) => (s.date > a ? s.date : a), "");
  // the 입출금 account a ledger entry moves: the one linked to its payment method, else the first 입출금 account
  function ledgerAcc(x, banks) {
    return (x.cardId && banks.find((a) => a.cardId === x.cardId)) || banks[0] || null;
  }
  // last typed balance of an account on or before `date` → { date, value }
  function lastTyped(acc, date) {
    let hit = null;
    local.assets.snaps.forEach((s) => {
      if (s.date <= date && s.bal && s.bal[acc.id] != null && (!hit || s.date > hit.date)) hit = { date: s.date, value: s.bal[acc.id] };
    });
    return hit;
  }
  // balance at the end of `date`: the last typed balance, then ledger income (+) / spending (−) after it (입출금 only)
  function balanceAt(acc, date) {
    const t = lastTyped(acc, date);
    if (!t) return null;
    let v = t.value, moved = false;
    if (acc.type === "bank") {
      const banks = accList().filter((a) => a.type === "bank");
      local.expenses.forEach((x) => {
        if (x.date > t.date && x.date <= date && ledgerAcc(x, banks) === acc) { v += isIn(x) ? x.amount : -x.amount; moved = true; }
      });
    }
    return { value: v, typed: t.date, est: moved };
  }
  // net worth at the end of `date` (debts count against it), split by type
  function netAt(date) {
    const by = { bank: 0, saving: 0, invest: 0, debt: 0 };
    let any = false;
    accList().forEach((a) => { const b = balanceAt(a, date); if (b) { any = true; by[a.type] += b.value; } });
    return any ? { net: by.bank + by.saving + by.invest - by.debt, by } : null;
  }
  // end of a month (today for this month); `real` = a balance was typed in that month, otherwise it's an estimate
  function monthNet(y, m) {
    const pre = `${y}-${pad(m + 1)}`, t = todayStr();
    if (`${pre}-01` > t) return null;
    const end = ymd(new Date(y, m + 1, 0));
    const n = netAt(end > t ? t : end);
    if (n) n.real = local.assets.snaps.some((s) => s.date.startsWith(pre));
    return n;
  }
  let assetRange = store("assetRange") === "all" ? "all" : "12";
  let asRO = null;
  function renderAssets() {
    const box = $("jAssets");
    if (!box || jMode !== "assets") return;
    const d = parseDay(jDate), y = d.getFullYear(), m = d.getMonth(), pre = `${y}-${pad(m + 1)}`;
    const accs = accList();
    if (!accs.length) {
      box.innerHTML = `<div class="as-empty"><div class="as-empty-ico">💎</div><h3>계좌를 추가하면 자산 대시보드가 채워져요</h3>
        <p class="muted">은행 앱에서 본 잔액을 가끔 적어 두면, 그 사이는 가계부 기록으로 자동 계산해요.<br>이 정보는 내 데이터 폴더(OneDrive)에만 저장되고 구글에는 올라가지 않아요.</p>
        <button type="button" class="btn-primary">＋ 첫 계좌 추가</button></div>`;
      box.querySelector("button").onclick = () => openAssetEditor("accounts");
      return;
    }
    const cur = monthNet(y, m), pmd = new Date(y, m - 1, 1), prev = monthNet(pmd.getFullYear(), pmd.getMonth());
    const month = local.expenses.filter((x) => x.date.startsWith(pre));
    const inn = month.filter(isIn).reduce((a, x) => a + x.amount, 0), out = sumOf(month);
    const delta = cur && prev ? cur.net - prev.net : null;
    const rate = inn ? Math.round(((inn - out) / inn) * 100) : null;
    // emergency fund: 입출금 balance ÷ average spending of the last 3 months that have records
    const past = [];
    for (let i = 1; i <= 3; i++) {
      const q = new Date(y, m - i, 1), k = `${q.getFullYear()}-${pad(q.getMonth() + 1)}`;
      const s = sumOf(local.expenses.filter((x) => x.date.startsWith(k)));
      if (s) past.push(s);
    }
    const avgOut = past.length ? past.reduce((a, v) => a + v, 0) / past.length : 0;
    const runway = cur && avgOut ? cur.by.bank / avgOut : null;
    // flow: money moved to savings / investments = how much they grew since last month
    const moved = cur && prev ? cur.by.saving + cur.by.invest - (prev.by.saving + prev.by.invest) : null;
    const endKey = (() => { const e = ymd(new Date(y, m + 1, 0)), t = todayStr(); return e > t ? t : e; })();
    const last = lastSnapDate();
    const stale = pre === todayStr().slice(0, 7) && (!last || last.slice(0, 7) < pre);
    const tot = cur ? ASSET_TYPES.reduce((a, t) => a + Math.abs(cur.by[t.id]), 0) : 0;

    const groups = ASSET_TYPES.map((t) => {
      const list = accs.filter((a) => a.type === t.id);
      if (!list.length) return "";
      return `<div class="as-grp"><div class="as-grp-h"><span>${t.name}</span><span class="muted">${list.length}</span></div>${list.map((a) => {
        const b = balanceAt(a, endKey), card = a.cardId && cardById(a.cardId);
        const sub = [card ? `${esc(card.name)} 연결` : "", a.type === "saving" && a.maturity ? `만기 ${a.maturity.slice(2).replace(/-/g, ".")}` : "", b ? `${mdOf(b.typed)} 입력${b.est ? " + 가계부" : ""}` : "잔액 없음"].filter(Boolean).join(" · ");
        return `<div class="as-acc" style="--c:${a.color}"><i></i><span class="as-acc-n"><b>${esc(a.name)}</b><small>${sub}</small></span><span class="as-acc-v${t.id === "debt" ? " debt" : ""}">${b ? (t.id === "debt" ? "−" : "") + (b.est ? "≈ " : "") + won(b.value) : "—"}</span></div>`;
      }).join("")}</div>`;
    }).join("");

    box.innerHTML = `<aside class="as-left">
        <section class="as-card as-net">
          <div class="as-head"><span class="card-title">순자산</span><span class="muted">${m + 1}월 ${cur && !cur.real ? "말 추정" : "기준"}</span></div>
          <div class="as-big">${cur ? swon(cur.net) : "—"}</div>
          <div class="as-delta ${delta > 0 ? "up" : delta < 0 ? "down" : ""}">${delta === null ? "지난달 기록 없음" : `지난달보다 ${delta >= 0 ? "▲" : "▼"} ${won(Math.abs(delta))}`}</div>
          <div class="as-bar">${cur && tot ? ASSET_TYPES.filter((t) => cur.by[t.id]).map((t) => `<i class="${t.id}" style="--c:${t.color};flex:${Math.abs(cur.by[t.id])}" title="${t.name} ${won(cur.by[t.id])}"></i>`).join("") : ""}</div>
          <ul class="as-legend">${ASSET_TYPES.map((t) => `<li style="--c:${t.color}"><i class="${t.id}"></i>${t.name}<b>${cur ? (t.id === "debt" && cur.by.debt ? "−" : "") + won(cur.by[t.id]) : "—"}</b></li>`).join("")}</ul>
        </section>
        <section class="as-card as-accs">
          <div class="as-head"><span class="card-title">계좌</span><button type="button" class="link-btn as-fix">✏️ 잔액 고치기</button></div>
          <div class="as-list">${groups}</div>
          <button type="button" class="btn-ghost small as-add">＋ 계좌 추가</button>
        </section>
      </aside>
      <div class="as-right">
        <div class="as-tiles">
          <div class="as-tile"><span>순자산</span><b>${cur ? swon(cur.net) : "—"}</b><small>${cur ? (cur.real ? `${mdOf(last)} 입력 + 가계부` : "가계부로 추정") : "잔액을 입력해 주세요"}</small></div>
          <div class="as-tile ${delta > 0 ? "up" : delta < 0 ? "down" : ""}"><span>이번 달 증감</span><b>${delta === null ? "—" : pwon(delta)}</b><small>${delta === null ? "지난달 기록 없음" : "지난달 말 대비"}</small></div>
          <div class="as-tile"><span>이번 달 저축률</span><b>${rate === null ? "—" : `${rate}%`}</b><small>${inn ? `수입 ${won(inn)} 중 ${swon(inn - out)} 남김` : "이번 달 수입 기록 없음"}</small></div>
          <div class="as-tile"><span>비상금</span><b>${runway === null ? "—" : `${runway.toFixed(1)}개월`}</b><small>${avgOut ? `입출금 ÷ 최근 ${past.length}개월 평균 지출 ${won(avgOut)}` : "지출 기록이 쌓이면 계산해요"}</small></div>
        </div>
        <section class="as-card as-trend">
          <div class="as-head"><span class="card-title">순자산 추이</span><span class="as-key"><span class="k-real">입력한 달</span><span class="k-est">가계부로 추정</span></span><span class="spacer"></span>
            <span class="segmented as-seg"><button type="button" data-r="12">12개월</button><button type="button" data-r="all">전체</button></span></div>
          <div class="as-chart"></div><div class="as-tip"></div>
        </section>
        <div class="as-row2">
          <section class="as-card as-goals"><div class="as-head"><span class="card-title">목표</span><button type="button" class="link-btn as-goal-add">＋ 목표</button></div><div class="as-goal-list"></div></section>
          <section class="as-card as-flow"><div class="as-head"><span class="card-title">${m + 1}월 흐름</span><span class="muted">가계부 연동</span></div>
            <div class="as-flow-rows">
              <div class="fr in"><span>수입</span><b>${pwon(inn)}</b></div>
              <div class="fr out"><span>지출 <small>가계부</small></span><b>${pwon(-out)}</b></div>
              <div class="fr mv"><span>저축·투자로 이체</span><b>${moved === null ? "—" : pwon(-moved)}</b></div>
              <div class="fr sum"><span>입출금에 남은 돈</span><b>${swon(inn - out - (moved || 0))}</b></div>
            </div>
            ${stale ? `<button type="button" class="as-remind">🔔 ${m + 1}월 잔액을 아직 확인하지 않았어요 · 지금 입력</button>` : '<p class="as-note">달이 바뀌면 잔액을 한 번 확인해 달라고 알려줘요</p>'}
          </section>
        </div>
      </div>`;
    box.querySelector(".as-fix").onclick = () => openAssetEditor("balance");
    box.querySelector(".as-add").onclick = () => openAssetEditor("accounts");
    box.querySelector(".as-goal-add").onclick = () => openAssetEditor("goals");
    const rm = box.querySelector(".as-remind");
    if (rm) rm.onclick = () => openAssetEditor("balance");
    // goals: progress follows the linked account (or the whole net worth)
    const gl = box.querySelector(".as-goal-list"), t = todayStr();
    if (!local.assets.goals.length) gl.innerHTML = '<p class="muted as-goal-empty">모으고 싶은 금액을 정해 두면 진행률을 보여 줘요</p>';
    local.assets.goals.forEach((g) => {
      const a = g.accountId && accById(g.accountId);
      const b = a ? balanceAt(a, t) : null, nn = a ? null : netAt(t);
      const have = a ? (b ? b.value : 0) : nn ? nn.net : 0;
      const pct = g.amount ? Math.max(0, Math.min(100, Math.round((have / g.amount) * 100))) : 0;
      const dd = g.due ? Math.ceil((parseDay(g.due) - parseDay(t)) / 864e5) : null;
      const el = document.createElement("div");
      el.className = "as-goal";
      el.innerHTML = `<div class="g-top"><b></b><span class="muted">${a ? esc(a.name) : "순자산"}${dd !== null ? ` · ${dd >= 0 ? `D-${dd}` : "기한 지남"}` : ""}</span><span class="g-pct">${pct}%</span></div>
        <div class="sm-bar${pct >= 100 ? " done" : ""}"><i style="width:${pct}%;background:${a ? a.color : "var(--accent)"}"></i></div>
        <div class="g-sub">${won(have)} / ${won(g.amount)}${pct < 100 ? ` · ${won(g.amount - have)} 남음` : " · 달성 🎉"}</div>`;
      el.querySelector("b").textContent = g.name;
      el.onclick = () => openAssetEditor("goals");
      gl.appendChild(el);
    });
    fadeScroll(gl);
    fadeScroll(box.querySelector(".as-list"));
    box.querySelectorAll(".as-seg button").forEach((b) => {
      b.classList.toggle("active", b.dataset.r === assetRange);
      b.onclick = () => { assetRange = b.dataset.r; store("assetRange", assetRange); renderAssets(); };
    });
    const chart = box.querySelector(".as-chart");
    const draw = () => drawNetTrend(chart, box.querySelector(".as-tip"), y, m);
    draw();
    if (asRO) asRO.disconnect();
    asRO = new ResizeObserver(() => draw());
    asRO.observe(chart);
  }
  // month-end net worth line: solid between months with typed balances, dashed where the ledger filled in
  function drawNetTrend(el, tip, y, m) {
    let n = 12;
    if (assetRange === "all") {
      const first = local.assets.snaps.reduce((a, s) => (!a || s.date < a ? s.date : a), "");
      n = first ? Math.max(2, (y - Number(first.slice(0, 4))) * 12 + m - (Number(first.slice(5, 7)) - 1) + 1) : 12;
    }
    const pts = [];
    for (let i = n - 1; i >= 0; i--) {
      const q = new Date(y, m - i, 1);
      pts.push({ y: q.getFullYear(), m: q.getMonth(), v: monthNet(q.getFullYear(), q.getMonth()) });
    }
    const W = Math.max(200, el.clientWidth || 600), H = Math.max(120, el.clientHeight || 170), L = 54, R = 12, T = 12, B = 22;
    const vals = pts.filter((p) => p.v).map((p) => p.v.net);
    if (!vals.length) { el.innerHTML = '<p class="muted as-chart-empty">잔액을 입력하면 달마다 순자산이 그려져요</p>'; return; }
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (hi === lo) { hi += Math.max(1, Math.abs(hi) * 0.1); lo -= Math.max(1, Math.abs(lo) * 0.1); }
    const padV = (hi - lo) * 0.12; hi += padV; lo -= padV;
    const X = (i) => L + (i / Math.max(1, pts.length - 1)) * (W - L - R);
    const Y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
    const man = (v) => { const a = Math.abs(v); return (v < 0 ? "−" : "") + (a >= 1e8 ? `${(a / 1e8).toFixed(1)}억` : `${Math.round(a / 1e4).toLocaleString("ko-KR")}만`); };
    let g = "";
    [0, 0.5, 1].forEach((f) => { const v = lo + (hi - lo) * f; g += `<line class="tg" x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}"/><text class="ty" x="${L - 8}" y="${Y(v) + 4}" text-anchor="end">${man(v)}</text>`; });
    const every = Math.ceil(pts.length / 12);
    pts.forEach((p, i) => { if (i % every === 0 || i === pts.length - 1) g += `<text x="${X(i)}" y="${H - 6}" text-anchor="middle">${p.m === 0 || i === 0 ? `${String(p.y).slice(2)}년 ` : ""}${p.m + 1}월</text>`; });
    let lines = "";
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      if (!a.v || !b.v) continue;
      lines += `<line class="${a.v.real && b.v.real ? "nl" : "nl est"}" x1="${X(i - 1)}" y1="${Y(a.v.net)}" x2="${X(i)}" y2="${Y(b.v.net)}"/>`;
    }
    const dots = pts.map((p, i) => (p.v ? `<circle class="${p.v.real ? "nd" : "nd est"}" cx="${X(i)}" cy="${Y(p.v.net)}" r="${i === pts.length - 1 ? 4.5 : 3.2}"/>` : "")).join("");
    el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="as-svg">${g}${lines}${dots}<line class="t-hover hidden" y1="${T}" y2="${H - B}"/><rect class="t-hit" x="0" y="0" width="${W}" height="${H}"/></svg>`;
    const svg = el.querySelector("svg"), hl = svg.querySelector(".t-hover");
    const show = (i) => {
      if (i === null) { hl.classList.add("hidden"); tip.textContent = ""; return; }
      const p = pts[i];
      hl.classList.remove("hidden"); hl.setAttribute("x1", X(i)); hl.setAttribute("x2", X(i));
      tip.textContent = `${p.y}년 ${p.m + 1}월 · ${p.v ? `${swon(p.v.net)}${p.v.real ? "" : " (가계부로 추정)"}` : "기록 없음"}`;
    };
    svg.addEventListener("mousemove", (e) => {
      const r = svg.getBoundingClientRect();
      show(Math.max(0, Math.min(pts.length - 1, Math.round((((e.clientX - r.left) / r.width) * W - L) / (W - L - R) * (pts.length - 1)))));
    });
    svg.addEventListener("mouseleave", () => show(null));
  }

  /* asset input window: 잔액 입력 | 계좌 관리 | 목표 (the dashboard only displays) */
  const AE_SECS = [
    { id: "balance", ico: "✏️", name: "잔액 입력", desc: "은행 앱에서 본 금액을 그대로 적어 주세요. 구글에는 올라가지 않아요." },
    { id: "accounts", ico: "🏦", name: "계좌 관리", desc: "삭제해도 지난 잔액 기록은 남아 있어요. 입출금 계좌에 결제 수단을 연결하면 가계부 지출이 그 계좌에서 빠져요." },
    { id: "goals", ico: "🎯", name: "목표", desc: "연결한 계좌의 최근 잔액(없으면 순자산)으로 진행률을 계산해요." },
  ];
  let aeSec = "balance", aeDraft = null;
  function openAssetEditor(sec) {
    let ov = $("assetOverlay");
    if (!ov) {
      ov = document.createElement("div");
      ov.id = "assetOverlay"; ov.className = "overlay hidden";
      ov.onmousedown = (e) => { if (e.target === ov) closeAssetEditor(); };
      document.body.appendChild(ov);
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !ov.classList.contains("hidden") && !document.querySelector(".dd-menu")) closeAssetEditor(); });
    }
    if (sec) aeSec = sec;
    if (!accList().length && aeSec === "balance") aeSec = "accounts";
    aeDraft = null;
    ov.innerHTML = `<div class="modal settings set2 as-editor" role="dialog" aria-label="자산 입력">
      <aside class="set-nav"><div class="set-nav-title">💎 자산</div><nav class="set-cats"></nav></aside>
      <div class="set-main"><div class="set-top"><div><h2 class="set-h"></h2><p class="set-desc"></p></div><button type="button" class="icon-btn set-close" aria-label="닫기" title="닫기 (Esc)">✕</button></div>
        <div class="set-body"></div><div class="ae-foot hidden"></div></div></div>`;
    ov.classList.remove("hidden");
    ov.querySelector(".set-close").onclick = closeAssetEditor;
    const nav = ov.querySelector(".set-cats");
    AE_SECS.forEach((c) => {
      const b = document.createElement("button");
      b.type = "button"; b.dataset.cat = c.id;
      b.innerHTML = `<span class="sc-ico">${c.ico}</span><span>${c.name}</span>`;
      b.onclick = () => { if (aeSec === c.id) return; aeSec = c.id; aeDraft = null; renderAssetEditor(); };
      nav.appendChild(b);
    });
    renderAssetEditor();
  }
  function closeAssetEditor() {
    const ov = $("assetOverlay");
    if (!ov || ov.classList.contains("hidden")) return;
    closeMenu();
    ov.classList.add("hidden");
    aeDraft = null;
    flush("assets");
    if (tab === "journal") renderJournal();
  }
  function saveAssets() { persist("assets"); }
  function renderAssetEditor() {
    const ov = $("assetOverlay");
    if (!ov) return;
    closeMenu();
    const s = AE_SECS.find((x) => x.id === aeSec);
    ov.querySelectorAll(".set-cats button").forEach((b) => b.classList.toggle("active", b.dataset.cat === aeSec));
    ov.querySelector(".set-h").textContent = s.name;
    ov.querySelector(".set-desc").textContent = s.desc;
    const body = ov.querySelector(".set-body"), foot = ov.querySelector(".ae-foot");
    const keep = body.dataset.sec === aeSec ? body.scrollTop : 0;
    body.dataset.sec = aeSec;
    body.innerHTML = ""; foot.innerHTML = "";
    foot.classList.toggle("hidden", aeSec !== "balance");
    if (aeSec === "balance") aeBalance(body, foot);
    else if (aeSec === "accounts") aeAccounts(body);
    else aeGoals(body);
    body.scrollTop = keep;
  }
  // amount text → number (0 allowed, empty → null)
  const parseBal = (v) => { const s = String(v || "").trim(); if (!s) return null; return /^[0,]+$/.test(s) ? 0 : parseAmount(s); };
  function aeBalance(body, foot) {
    const accs = accList();
    if (!aeDraft) aeDraft = { date: todayStr(), vals: null };
    const date = aeDraft.date, before = ymd(addDays(parseDay(date), -1));
    if (!aeDraft.vals) {
      const same = local.assets.snaps.find((s) => s.date === date);
      aeDraft.vals = {};
      accs.forEach((a) => {
        if (same && same.bal[a.id] != null) aeDraft.vals[a.id] = same.bal[a.id];
        else if (a.type === "bank") { const b = balanceAt(a, date); if (b) aeDraft.vals[a.id] = b.value; }
      });
    }
    const dd = parseDay(date);
    body.innerHTML = `<div class="ae-date"><span class="lbl">기준일</span>
        <div class="datenav small"><button type="button" class="icon-btn ae-prev" aria-label="전날">‹</button><label class="ae-day"><span>${dd.getFullYear()}년 ${dd.getMonth() + 1}월 ${dd.getDate()}일 (${DOW[dd.getDay()]})</span><input type="date" value="${date}" max="${todayStr()}"></label><button type="button" class="icon-btn ae-next" aria-label="다음날"${date >= todayStr() ? " disabled" : ""}>›</button></div>
        <span class="spacer"></span><button type="button" class="btn-ghost small ae-fill">지난 값 그대로 채우기</button></div>
      <div class="ae-grid"><div class="ae-colhead"><span>계좌</span><span>지난 기록</span><span>지금 잔액</span><span>차이</span></div></div>`;
    const grid = body.querySelector(".ae-grid");
    const rows = [];
    ASSET_TYPES.forEach((t) => {
      const list = accs.filter((a) => a.type === t.id);
      if (!list.length) return;
      grid.insertAdjacentHTML("beforeend", `<div class="ae-group"><b>${t.name}</b>${t.hint ? `<span class="muted">${t.hint}</span>` : ""}</div>`);
      list.forEach((a) => {
        const p = lastTyped(a, before), card = a.cardId && cardById(a.cardId);
        const row = document.createElement("div");
        row.className = "ae-row";
        row.style.setProperty("--c", a.color);
        row.innerHTML = `<span class="ae-name"><i></i><span><b></b>${card ? `<small>${esc(card.name)} 연결</small>` : ""}</span></span>
          <span class="ae-prev">${p ? `${won(p.value)}<small>${mdOf(p.date)}</small>` : '<span class="muted">—</span>'}</span>
          <span class="ae-in-wrap"><input class="input ae-in" inputmode="numeric" placeholder="${p ? p.value.toLocaleString("ko-KR") : "0"}"><em>원</em></span><span class="ae-diff"></span>`;
        row.querySelector("b").textContent = a.name;
        const inp = row.querySelector(".ae-in"), diff = row.querySelector(".ae-diff");
        const v0 = aeDraft.vals[a.id];
        if (v0 != null) inp.value = v0.toLocaleString("ko-KR");
        liveCommas(inp);
        const paint = () => {
          const v = aeDraft.vals[a.id];
          if (v == null || !p) { diff.textContent = ""; diff.className = "ae-diff"; return; }
          const dv = (v - p.value) * (a.type === "debt" ? -1 : 1);
          diff.textContent = dv ? pwon(dv) : "변동 없음";
          diff.className = "ae-diff" + (dv > 0 ? " up" : dv < 0 ? " down" : "");
        };
        inp.addEventListener("input", () => { aeDraft.vals[a.id] = parseBal(inp.value); paint(); paintFoot(); });
        inp.addEventListener("change", () => { const v = aeDraft.vals[a.id]; if (v != null) inp.value = v.toLocaleString("ko-KR"); });
        inp.addEventListener("keydown", (e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          const i = rows.indexOf(inp);
          if (rows[i + 1]) rows[i + 1].focus(); else foot.querySelector(".ae-save").focus();
        });
        rows.push(inp);
        paint();
        grid.appendChild(row);
      });
    });
    const go = (k) => { aeDraft = { date: k, vals: null }; renderAssetEditor(); };
    body.querySelector(".ae-prev").onclick = () => go(before);
    body.querySelector(".ae-next").onclick = () => go(ymd(addDays(dd, 1)));
    const di = body.querySelector(".ae-day input");
    di.onchange = () => { if (di.value) go(di.value > todayStr() ? todayStr() : di.value); };
    body.querySelector(".ae-day").onclick = (e) => { if (e.target !== di) { e.preventDefault(); try { di.showPicker(); } catch (_) { di.focus(); } } };
    body.querySelector(".ae-fill").onclick = () => {
      accs.forEach((a) => {
        if (a.type === "bank") { const b = balanceAt(a, date); if (b) aeDraft.vals[a.id] = b.value; return; }
        const p = lastTyped(a, before);
        if (p) aeDraft.vals[a.id] = p.value;
      });
      renderAssetEditor();
    };
    // footer: the net worth after saving (empty fields keep their last value)
    const result = () => {
      const bal = {};
      accs.forEach((a) => {
        const v = aeDraft.vals[a.id];
        if (v != null) bal[a.id] = v;
        else { const p = lastTyped(a, before); if (p) bal[a.id] = p.value; }
      });
      return bal;
    };
    const paintFoot = () => {
      const bal = result();
      const net = accs.reduce((s, a) => s + (bal[a.id] == null ? 0 : a.type === "debt" ? -bal[a.id] : bal[a.id]), 0);
      const nowN = netAt(date);
      const dv = nowN ? net - nowN.net : null;
      foot.querySelector(".ae-sum").innerHTML = `저장하면 순자산 <b>${swon(net)}</b>${dv ? ` <span class="${dv > 0 ? "up" : "down"}">(${pwon(dv)})</span>` : ""}`;
    };
    foot.innerHTML = '<span class="ae-sum"></span><span class="spacer"></span><button type="button" class="btn-ghost ae-cancel">취소</button><button type="button" class="btn-primary ae-save">저장</button>';
    paintFoot();
    foot.querySelector(".ae-cancel").onclick = closeAssetEditor;
    foot.querySelector(".ae-save").onclick = () => {
      if (!accs.some((a) => aeDraft.vals[a.id] != null)) return toast("잔액을 하나 이상 적어 주세요");
      const bal = result();
      local.assets.snaps = local.assets.snaps.filter((s) => s.date !== date);
      local.assets.snaps.push({ date, bal, saved: new Date().toISOString() });
      local.assets.snaps.sort((a, b) => a.date.localeCompare(b.date));
      saveAssets();
      toast(`${mdOf(date)} 잔액을 저장했어요`);
      closeAssetEditor();
    };
    setTimeout(() => { const first = rows.find((r) => !r.value) || rows[0]; if (first) first.focus(); }, 30);
  }
  function aeAccounts(body) {
    const all = local.assets.accounts, gone = all.filter((a) => a.deleted);
    ASSET_TYPES.forEach((t) => {
      const list = all.filter((a) => !a.deleted && a.type === t.id);
      const sec = document.createElement("section");
      sec.className = "set-sec";
      sec.innerHTML = `<div class="set-sec-title">${t.name}${t.hint ? ` <span class="muted">· ${t.hint}</span>` : ""}</div><ul class="ae-accs"></ul>`;
      const ul = sec.querySelector("ul");
      if (!list.length) ul.innerHTML = '<li class="muted">없음</li>';
      list.forEach((a) => {
        const li = document.createElement("li");
        li.innerHTML = `<input class="input cat-name" maxlength="24"><span class="ae-type"></span><span class="ae-extra"></span><button type="button" class="btn-ghost small cat-del">삭제</button>`;
        li.prepend(colorButton(a.color, (v) => { a.color = v; saveAssets(); }));
        const nm = li.querySelector(".cat-name");
        nm.value = a.name;
        nm.onchange = () => { const v = nm.value.trim(); if (v) { a.name = v; saveAssets(); } else nm.value = a.name; };
        li.querySelector(".ae-type").appendChild(dropdown({
          value: a.type, cls: "small", title: "종류",
          options: ASSET_TYPES.map((x) => ({ value: x.id, label: x.name, color: x.color })),
          onChange: (v) => { a.type = v; if (v !== "bank") delete a.cardId; if (v !== "saving") delete a.maturity; saveAssets(); renderAssetEditor(); },
        }));
        const ex = li.querySelector(".ae-extra");
        if (a.type === "bank") {
          ex.appendChild(dropdown({
            value: a.cardId || "", cls: "small", title: "연결된 결제 수단 (가계부 지출이 이 계좌에서 빠져요)",
            options: [{ value: "", label: "결제 수단 연결 안 함", short: "연결 안 함" }, ...cardList().filter((c) => !c.deleted || c.id === a.cardId).map((c) => ({ value: c.id, label: `${c.name}${c.type ? ` (${CARD_TYPES[c.type]})` : ""}`, short: c.name, color: c.color }))],
            onChange: (v) => { if (v) all.forEach((o) => { if (o !== a && o.cardId === v) delete o.cardId; }); a.cardId = v || undefined; saveAssets(); renderAssetEditor(); },
          }));
        } else if (a.type === "saving") {
          ex.innerHTML = '<label class="ae-mat"><span>만기</span><input type="date" class="input"></label>';
          const mi = ex.querySelector("input");
          mi.value = a.maturity || "";
          mi.onchange = () => { a.maturity = mi.value || undefined; saveAssets(); };
        }
        const del = li.querySelector(".cat-del");
        del.onclick = () => armDelete(del, () => {
          a.deleted = true;
          local.assets.goals.forEach((g) => { if (g.accountId === a.id) g.accountId = null; });
          saveAssets(); renderAssetEditor();
        });
        ul.appendChild(li);
      });
      body.appendChild(sec);
    });
    const add = document.createElement("section");
    add.className = "set-sec";
    add.innerHTML = '<div class="set-sec-title">계좌 추가</div><form class="ae-add"><input class="input" placeholder="이름 (예: 토스 입출금, 청년도약계좌)" maxlength="24"><span class="ae-type"></span><button class="btn-primary small">추가</button></form>';
    let newType = "bank";
    add.querySelector(".ae-type").appendChild(dropdown({
      value: newType, cls: "small", title: "종류",
      options: ASSET_TYPES.map((x) => ({ value: x.id, label: x.name, color: x.color })),
      onChange: (v) => { newType = v; },
    }));
    add.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      const input = add.querySelector("input"), name = input.value.trim();
      if (!name) return input.focus();
      const used = new Set(all.map((a) => a.color));
      all.push({ id: uid(), name, type: newType, color: PROJ_COLORS.find((c) => !used.has(c)) || aType(newType).color, deleted: false });
      saveAssets(); renderAssetEditor();
      const again = $("assetOverlay").querySelector(".ae-add input");
      if (again) again.focus();
    };
    body.appendChild(add);
    if (gone.length) {
      const g = document.createElement("section");
      g.className = "set-sec";
      g.innerHTML = '<div class="set-sec-title gone-title">삭제한 계좌 <span class="muted">· 지난 잔액 기록은 그대로 남아 있어요</span></div><ul class="ae-accs gone"></ul>';
      gone.forEach((a) => {
        const li = document.createElement("li");
        li.innerHTML = `<span class="cat-swatch" style="--c:${a.color}"></span><span class="cat-gone-name"></span><span class="muted">${aType(a.type).name}</span><span></span><button type="button" class="btn-ghost small cat-restore">되살리기</button>`;
        li.querySelector(".cat-gone-name").textContent = a.name;
        li.querySelector(".cat-restore").onclick = () => { a.deleted = false; saveAssets(); renderAssetEditor(); };
        g.querySelector("ul").appendChild(li);
      });
      body.appendChild(g);
    }
  }
  function aeGoals(body) {
    const goals = local.assets.goals;
    const accOpts = () => [{ value: "", label: "순자산 전체", short: "순자산" }, ...accList().filter((a) => a.type !== "debt").map((a) => ({ value: a.id, label: `${a.name} (${aType(a.type).name})`, short: a.name, color: a.color }))];
    const sec = document.createElement("section");
    sec.className = "set-sec";
    sec.innerHTML = '<div class="ae-ghead"><span>이름</span><span>목표 금액</span><span>연결 계좌</span><span>기한 (선택)</span><span></span></div><ul class="ae-goals"></ul>';
    const ul = sec.querySelector("ul");
    if (!goals.length) ul.innerHTML = '<li class="muted">아직 목표가 없어요</li>';
    goals.forEach((g) => {
      const li = document.createElement("li");
      li.innerHTML = `<input class="input g-name" maxlength="24"><span class="ae-in-wrap"><input class="input g-amt" inputmode="numeric"><em>원</em></span><span class="g-acc"></span><input type="date" class="input g-due"><button type="button" class="btn-ghost small cat-del">삭제</button>`;
      const nm = li.querySelector(".g-name"), am = li.querySelector(".g-amt"), du = li.querySelector(".g-due");
      nm.value = g.name; am.value = g.amount.toLocaleString("ko-KR"); du.value = g.due || "";
      liveCommas(am);
      nm.onchange = () => { const v = nm.value.trim(); if (v) { g.name = v; saveAssets(); } else nm.value = g.name; };
      am.onchange = () => { const v = parseBal(am.value); if (v) { g.amount = v; saveAssets(); } am.value = g.amount.toLocaleString("ko-KR"); };
      du.onchange = () => { g.due = du.value || null; saveAssets(); };
      li.querySelector(".g-acc").appendChild(dropdown({ value: g.accountId || "", cls: "small", title: "진행률을 계산할 계좌", options: accOpts(), onChange: (v) => { g.accountId = v || null; saveAssets(); } }));
      const del = li.querySelector(".cat-del");
      del.onclick = () => armDelete(del, () => { local.assets.goals = goals.filter((x) => x !== g); saveAssets(); renderAssetEditor(); });
      ul.appendChild(li);
    });
    body.appendChild(sec);
    const add = document.createElement("section");
    add.className = "set-sec";
    add.innerHTML = '<div class="set-sec-title">목표 추가</div><form class="ae-gadd"><input class="input g-name" placeholder="예: 비상금, 여행, 전세 보증금" maxlength="24"><span class="ae-in-wrap"><input class="input g-amt" inputmode="numeric" placeholder="목표 금액"><em>원</em></span><button class="btn-primary small">추가</button></form>';
    liveCommas(add.querySelector(".g-amt"));
    add.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      const n = add.querySelector(".g-name"), a = add.querySelector(".g-amt");
      const name = n.value.trim(), amount = parseBal(a.value);
      if (!name) return n.focus();
      if (!amount) return a.focus();
      goals.push({ id: uid(), name, amount, accountId: null, due: null });
      saveAssets(); renderAssetEditor();
    };
    body.appendChild(add);
  }
  function renderJEntry() {
    const entry = local.journal[jDate] || { text: "" };
    renderJHead();
    $("jSaved").textContent = entry.updated ? `마지막 저장 ${new Date(entry.updated).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}` : "";
    const text = $("jText");
    if (document.activeElement !== text || text.dataset.date !== jDate) text.value = entry.text || "";
    text.dataset.date = jDate;
    renderMoods();
    renderDiary();
    renderJTT();
    renderJTray();
  }

  /* ---------- diary sections (설정 › 일기: on/off, order, names, own sections) ---------- */
  // round 14: 오늘 한 일 · 좋았던 것 · 아쉬운 점 were removed from the screen (what was written stays in the data)
  const DIARY_SECS = [["line", "오늘의 구절"], ["song", "오늘의 노래"], ["sleep", "수면 · 컨디션"], ["mood", "감정"], ["free", "자유 메모"]];
  const stars = (n, cls = "") => `<span class="stars ${cls}">${"★".repeat(n)}<span class="off">${"★".repeat(5 - n)}</span></span>`;
  function diaryCfg() {
    const s = local.settings.diary && typeof local.settings.diary === "object" ? local.settings.diary : (local.settings.diary = {});
    s.order = Array.isArray(s.order) ? s.order : [];
    s.off = Array.isArray(s.off) ? s.off : [];
    s.names = s.names && typeof s.names === "object" ? s.names : {};
    if (s.names.line === "오늘의 문장") delete s.names.line; // the old default name follows the new default
    s.custom = Array.isArray(s.custom) ? s.custom : [];
    const all = [...DIARY_SECS.map((x) => x[0]), ...s.custom.map((c) => "c_" + c.id)];
    const order = s.order.filter((k) => all.includes(k));
    all.forEach((k) => { if (!order.includes(k)) order.push(k); });
    const base = (k) => (DIARY_SECS.find((x) => x[0] === k) || [])[1] || (s.custom.find((c) => "c_" + c.id === k) || {}).name || "";
    return { s, order, on: (k) => !s.off.includes(k), name: (k) => s.names[k] || base(k), base };
  }
  const sleepMins = (e) => {
    if (!e || !e.bed || !e.wake) return null;
    const [bh, bm] = e.bed.split(":").map(Number), [wh, wm] = e.wake.split(":").map(Number);
    let m = wh * 60 + wm - (bh * 60 + bm);
    if (m <= 0) m += 1440;
    return m;
  };
  const hmLen = (m) => (m == null ? "" : `${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ""}`);
  const entryEmpty = (e) => !(e.text || "").trim() && !(e.moods || []).length && !e.tt && !(e.line || "").trim() && !(e.from || "").trim() &&
    !(e.song || "").trim() && !(e.songFrom || "").trim() &&
    !(e.good || []).some((x) => (x || "").trim()) && !(e.bad || "").trim() && !e.bed && !e.wake && !e.cond &&
    !Object.values(e.notes || {}).some((x) => (x || "").trim()) && !Object.values(e.custom || {}).some((x) => (x || "").trim());
  const curEntry = () => local.journal[jDate] || {};
  const typing = (el) => document.activeElement === el && el.dataset.date === jDate;
  const setVal = (el, v) => { if (!typing(el)) el.value = v || ""; el.dataset.date = jDate; };
  // multi-line fields grow with what's written (up to `max` lines, then they scroll)
  function growArea(el, max) {
    if (!el) return;
    el.style.height = "auto";
    const cs = getComputedStyle(el), lh = parseFloat(cs.lineHeight) || 22;
    const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    const h = el.scrollHeight + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    el.style.height = Math.min(h, max ? lh * max + pad : Infinity) + "px";
    el.style.overflowY = max && h > lh * max + pad ? "auto" : "hidden";
  }
  const growAll = () => growArea($("jLine"), 3); // 자유 메모 fills the card instead
  // fixed layout: [tray / time grid | what you write | the day as a diary]
  function renderDiary() {
    const cfg = diaryCfg(), root = $("jDiary");
    DIARY_SECS.forEach(([k]) => {
      const n = root.querySelector(`#jInput [data-sec="${k}"]`);
      if (!n) return;
      n.classList.toggle("hidden", !cfg.on(k));
      const nm = n.querySelector(".jsec-name");
      if (nm) nm.textContent = cfg.name(k);
    });
    // 감정 sits in the 수면 · 컨디션 block: the block stays while either is on
    const sl = root.querySelector('#jInput .jsec[data-sec="sleep"]');
    sl.classList.toggle("hidden", !cfg.on("sleep") && !cfg.on("mood"));
    sl.classList.toggle("only-mood", !cfg.on("sleep") && cfg.on("mood"));
    root.querySelector("#jInput .j-pair").classList.toggle("hidden", !cfg.on("line") && !cfg.on("song"));
    const e = curEntry();
    setVal($("jLine"), e.line);
    setVal($("jFrom"), e.from);
    setVal($("jSong"), e.song);
    setVal($("jSongFrom"), e.songFrom);
    setVal($("jBed"), e.bed); setVal($("jWake"), e.wake);
    $("jSleepLen").textContent = sleepMins(e) != null ? `😴 ${hmLen(sleepMins(e))}` : "";
    requestAnimationFrame(growAll);
    renderPreview();
    // condition: five gray stars, the picked one and those before it light up; the same star again clears it
    const cond = $("jCond");
    cond.innerHTML = "";
    for (let i = 1; i <= 5; i++) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "st" + (e.cond >= i ? " on" : ""); b.textContent = "★";
      b.title = e.cond === i ? "다시 누르면 지워요" : `컨디션 ${i}점`;
      b.onclick = () => { updateEntry({ cond: e.cond === i ? null : i }); flush("journal"); renderDiary(); renderJCal(); };
      cond.appendChild(b);
    }
    $("jCondNum").textContent = e.cond ? `${e.cond} / 5` : "아직 없어요";
  }
  // 오늘의 일기: what was saved, written up — 날짜 > 수면 · 컨디션 > 자유 메모 > 오늘의 노래 & 구절
  function renderPreview() {
    const box = $("jPreview");
    if (!box) return;
    const cfg = diaryCfg(), e = curEntry(), d = parseDay(jDate);
    const head = (t) => `<div class="jp-h"><span>${esc(t)}</span></div>`;
    const multi = (s) => esc(s.trim()).replace(/\n/g, "<br>");
    const secs = [];
    // 수면 · 컨디션 (+ 감정)
    const sm = sleepMins(e), ms = cfg.on("mood") ? moodsOf(e) : [];
    // one line when it fits (🌙 — ☀️ · 컨디션 · 감정); a narrow window breaks it after the sleep part
    const parts = [];
    if (cfg.on("sleep") && (e.bed || e.wake)) parts.push(`<span class="jp-sleep"><span>🌙 ${esc(e.bed || "–")}</span><span class="jp-dash">—</span><span>☀️ ${esc(e.wake || "–")}</span>${sm != null ? `<span class="jp-len">${hmLen(sm)}</span>` : ""}</span>`);
    if (cfg.on("sleep") && e.cond) parts.push(`<span class="jp-mt"><span class="jp-k">컨디션</span> ${stars(e.cond)}</span>`);
    if (ms.length) parts.push(`<span class="jp-mt"><span class="jp-k">${esc(cfg.name("mood"))}</span> ${ms.map((k) => `<span class="jp-mood" style="--mc:${moodDef(k)[1]}"><i></i>${esc(moodDef(k)[3])}</span>`).join(" ")}</span>`);
    const sleep = parts.length ? `<div class="jp-sleepline">${parts.join("")}</div>` : "";
    const sleepName = cfg.on("sleep") ? cfg.name("sleep") : cfg.name("mood");
    if (sleep) secs.push(head(sleepName) + sleep);
    // 자유 메모
    if (cfg.on("free") && (e.text || "").trim()) secs.push(head(cfg.name("free")) + `<div class="jp-text">${multi(e.text)}</div>`);
    // 오늘의 노래 & 구절
    let sq = "";
    const song = cfg.on("song") && (e.song || "").trim(), line = cfg.on("line") && (e.line || "").trim();
    if (song) sq += `<div class="jp-song">🎵 <b>${esc(song)}</b>${(e.songFrom || "").trim() ? `<span class="jp-from"> — ${esc(e.songFrom.trim())}</span>` : ""}</div>`;
    if (line) sq += `<blockquote class="jp-quote">“${multi(e.line)}”${(e.from || "").trim() ? `<span class="jp-from">— ${esc(e.from.trim())}</span>` : ""}</blockquote>`;
    if (sq) {
      const sn = cfg.name("song"), ln = cfg.name("line");
      const name = song && line ? `${sn} & ${sn.startsWith("오늘의 ") && ln.startsWith("오늘의 ") ? ln.slice(4) : ln}` : song ? sn : ln;
      secs.push(head(name) + sq);
    }
    const t = e.updated ? new Date(e.updated) : null;
    box.innerHTML = `<div class="jp-top"><span class="jsec-t">오늘의 일기</span>${t ? `<span class="jp-saved" title="마지막 저장">✓ 저장됨 ${pad(t.getHours())}:${pad(t.getMinutes())}</span>` : ""}</div>
      <div class="jp-date">${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 ${DOW[d.getDay()]}요일</div>
      <div class="jp-body">${secs.length ? secs.join("") : '<div class="jp-empty muted">왼쪽에 적고 Enter를 누르면 여기에 일기로 정리돼요.</div>'}</div>`;
  }
  // a saved field: the diary on the right is written again and its ✓ blinks
  function commitDiary() {
    flush("journal");
    renderPreview(); renderJCal();
    const s = document.querySelector("#jPreview .jp-saved");
    if (s) { s.classList.remove("flash"); void s.offsetWidth; s.classList.add("flash"); }
  }

  /* ---------- 📅 한 달 모아보기: each day's sentence, emotions, sleep and condition ---------- */
  let jView = store("jView") === "month" ? "month" : "day";
  function setJView(v) { flush("journal"); smooth(() => { jView = v; store("jView", v); renderJournal(); }); }
  // 12,000 → 1.2만 · 135,000 → 13.5만 · 9,500 stays (the phone's narrow month cells)
  const shortWon = (n) => (n < 10000 ? n.toLocaleString("ko-KR") : `${+(n / 10000).toFixed(n < 100000 ? 1 : 0)}만`);
  function renderMonthView() {
    const box = $("jMonthView");
    const d = parseDay(jDate), y = d.getFullYear(), m = d.getMonth(), days = new Date(y, m + 1, 0).getDate();
    const pre = `${y}-${pad(m + 1)}`, t0 = todayStr();
    const rows = [];
    for (let n = 1; n <= days; n++) { const k = `${pre}-${pad(n)}`; const e = local.journal[k]; if (e) rows.push([k, e]); }
    const moodCount = {};
    let sl = [], cd = [];
    rows.forEach(([, e]) => {
      const ms = moodsOf(e); if (ms.length) moodCount[ms[0]] = (moodCount[ms[0]] || 0) + 1;
      const s = sleepMins(e); if (s != null) sl.push(s);
      if (e.cond) cd.push(e.cond);
    });
    const avg = (a) => (a.length ? a.reduce((x, v) => x + v, 0) / a.length : null);
    const mood = MOOD_COLORS.filter(([k]) => moodCount[k]).sort((a, b) => moodCount[b[0]] - moodCount[a[0]]);
    const aS = avg(sl), aC = avg(cd);
    const total = Object.values(moodCount).reduce((a, v) => a + v, 0);
    const rr = typeof routineMonthRate === "function" ? routineMonthRate(y, m) : null;
    // left: the month as a calendar (emotion dots · condition stars · the day's sentence); right: the summary, stacked
    let cal = `<div class="jmv-cal card"><div class="jmv-grid">${DOW.split("").map((w, i) => `<div class="jmv-dow${i === 0 ? " sun" : i === 6 ? " sat" : ""}">${w}</div>`).join("")}`;
    const first = new Date(y, m, 1).getDay();
    for (let i = 0; i < first; i++) cal += '<div class="jmv-d out"></div>';
    for (let n = 1; n <= days; n++) {
      const k = `${pre}-${pad(n)}`, e = local.journal[k] || {}, ms = moodsOf(e), s = sleepMins(e), dw = (first + n - 1) % 7;
      const lead = ms.length ? moodDef(ms[0])[1] : null;
      const tip = [s != null ? `수면 ${hmLen(s)}` : "", e.cond ? `컨디션 ${e.cond}/5` : "", ...(typeof routinesDoneOn === "function" ? routinesDoneOn(k) : [])].filter(Boolean).join(" · ");
      cal += `<button type="button" class="jmv-d${k === t0 ? " today" : ""}${dw === 0 ? " sun" : dw === 6 ? " sat" : ""}" data-d="${k}"${lead ? ` style="--mc:${lead}"` : ""} title="${esc(tip || "누르면 이날 일기로")}">
        <span class="jmv-n">${n}${k === t0 ? "<em>오늘</em>" : ""}</span>
        <span class="jmv-dots">${ms.map((x, i) => `<i class="${i ? "" : "lead"}" style="--mc:${moodDef(x)[1]}"></i>`).join("")}</span>
        ${e.cond ? stars(e.cond, "jmv-st") : ""}
        ${(e.song || "").trim() ? `<span class="jmv-song">🎵 ${esc(e.song.trim())}${(e.songFrom || "").trim() ? ` — ${esc(e.songFrom.trim())}` : ""}</span>` : ""}
        <span class="jmv-line">${esc((e.line || "").trim().split(/\s*\n\s*/).join(" / "))}${(e.line || "").trim() && (e.from || "").trim() ? `<small class="jmv-from"> — ${esc(e.from.trim())}</small>` : ""}</span></button>`;
    }
    for (let i = (first + days) % 7; i && i < 7; i++) cal += '<div class="jmv-d out"></div>'; // fill the last week (the phone draws a full grid)
    cal += "</div></div>";
    box.innerHTML = `${cal}<div class="jmv-side">
        <div class="jmv-tile card"><div class="dt-lbl">기분 분포 <span class="muted">대표 감정</span></div>
          ${total ? `<div class="jmv-bar">${mood.map(([k, c]) => `<i style="flex:${moodCount[k]};background:${c}"></i>`).join("")}</div>
          <div class="jmv-moods">${mood.map(([k, c, , w]) => `<span class="jmv-mood" style="--mc:${c}"><i></i>${w} <b>${moodCount[k]}일</b></span>`).join("")}</div>` : '<div class="muted">아직 없어요</div>'}</div>
        <div class="jmv-tile card"><div class="dt-lbl">평균 수면</div><div class="dt-num">${aS != null ? hmLen(Math.round(aS)) : "–"}</div><div class="dt-sub">${sl.length}일 기록</div></div>
        <div class="jmv-tile card"><div class="dt-lbl">평균 컨디션</div><div class="dt-num">${aC != null ? `<span class="st-one">★</span> ${aC.toFixed(1)}` : "–"}</div><div class="dt-sub">${cd.length}일 기록</div></div>
        <div class="jmv-tile card"><div class="dt-lbl">루틴 달성률</div><div class="dt-num">${rr && rr.goal ? `${Math.round((rr.done / rr.goal) * 100)}%` : "–"}</div><div class="dt-sub">${rr && rr.goal ? `${rr.done} / ${rr.goal}회` : "진행 중인 루틴이 없어요"}</div></div>
      </div>`;
    box.querySelectorAll(".jmv-d[data-d]").forEach((b) => (b.onclick = () => { jView = "day"; store("jView", "day"); setJDate(b.dataset.d); }));
  }
  function setMoods(list) {
    updateEntry({ moods: list });
    renderMoods(); commitDiary();
  }
  function renderMoods() {
    const sel = moodsOf(local.journal[jDate]);
    const moods = $("jMoods");
    // the buttons stay and only their state flips
    let dots = [...moods.querySelectorAll(".mood-dot")];
    if (dots.length !== MOOD_COLORS.length) {
      moods.innerHTML = "";
      dots = MOOD_COLORS.map(([key, color, , word]) => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "mood-dot"; b.dataset.k = key;
        b.style.setProperty("--mc", color);
        b.innerHTML = `<i class="md"></i><span class="mw">${word}</span>`;
        b.setAttribute("aria-label", word);
        moods.appendChild(b);
        return b;
      });
      const c = document.createElement("button");
      c.type = "button"; c.className = "mood-clear"; c.textContent = "⊘"; c.title = "감정 모두 해제";
      moods.appendChild(c);
    }
    dots.forEach((b) => {
      const key = b.dataset.k, on = sel.includes(key);
      b.classList.toggle("sel", on);
      b.setAttribute("aria-pressed", String(on));
      b.onclick = () => setMoods(on ? sel.filter((k) => k !== key) : [...sel, key]);
    });
    const clr = moods.querySelector(".mood-clear");
    clr.disabled = !sel.length;
    clr.onclick = () => setMoods([]);
    // the same emotions as tags at the top of the diary page
    const tags = $("jTags");
    tags.innerHTML = "";
    sel.forEach((k, i) => {
      const [, color, , word] = moodDef(k);
      const t = document.createElement("button");
      t.type = "button"; t.className = "mtag" + (i ? "" : " lead");
      t.style.setProperty("--mc", color);
      t.innerHTML = `${i ? "" : '<span class="star">★</span>'}<i class="md"></i>${word}<span class="x" title="빼기">✕</span>`;
      t.title = i ? "누르면 대표 감정으로" : "대표 감정 (미니 캘린더에 이 색이 보여요)";
      t.onclick = (e) => {
        if (e.target.closest(".x")) setMoods(sel.filter((x) => x !== k));
        else if (i) setMoods([k, ...sel.filter((x) => x !== k)]);
      };
      tags.appendChild(t);
    });
  }
  function updateEntry(patch) {
    const prev = local.journal[jDate] || {};
    const entry = { text: "", ...prev, moods: moodsOf(prev), ...patch, updated: new Date().toISOString() };
    delete entry.mood;
    if (entry.tt && !entry.tt.length) delete entry.tt;
    if (entryEmpty(entry)) delete local.journal[jDate];
    else local.journal[jDate] = entry;
    $("jSaved").textContent = "저장 중…";
    persist("journal", 500, (ok) => { if (ok) $("jSaved").textContent = "저장됨 ✓"; });
  }
  // ledger: big month calendar, spending on top (gray), income below (main color), darker = spent more
  // header: [오늘] ‹ 2026년 12월 › … [전체] [체크카드] [신용카드] … (one payment method at a time)
  let calCard = store("calCard") || "";
  function shiftMonth(n) {
    // same day of the month (the last day when the month is shorter: 1/31 → 2/28)
    const d = parseDay(jDate);
    const last = new Date(d.getFullYear(), d.getMonth() + n + 1, 0).getDate();
    setJDate(ymd(new Date(d.getFullYear(), d.getMonth() + n, Math.min(d.getDate(), last))));
  }
  function renderMonthCal() {
    const box = $("jMonthCal");
    if (!box || jMode !== "money") return;
    const d = parseDay(jDate), y = d.getFullYear(), m = d.getMonth();
    const first = new Date(y, m, 1), days = new Date(y, m + 1, 0).getDate();
    const pre = `${y}-${pad(m + 1)}`;
    const cards = cardList().filter((c) => !c.deleted || c.id === calCard);
    if (calCard && !cardById(calCard)) { calCard = ""; store("calCard", ""); }
    const outs = {}, ins = {};
    local.expenses.forEach((x) => {
      if (!x.date.startsWith(pre)) return;
      if (calCard && (isIn(x) || x.cardId !== calCard)) return; // one payment method: its spending only
      const t = isIn(x) ? ins : outs;
      t[x.date] = (t[x.date] || 0) + x.amount;
    });
    const max = Math.max(0, ...Object.values(outs));
    const cardSum = Object.values(outs).reduce((a, v) => a + v, 0);
    const rows = Math.ceil((first.getDay() + days) / 7);
    const cc = calCard && cardById(calCard);
    // the month moves with the arrows at the top; here the title is the picked day
    let html = `<div class="jmc-head">
        <span class="dn-title jmc-title">${m + 1}월 ${d.getDate()}일 ${DOW[d.getDay()]}요일</span>
        ${cc ? `<span class="jmc-cardsum" style="--c:${cc.color}">${esc(cc.name)} · 이번 달 <b>${won(cardSum)}</b></span>` : `<span class="jmc-key"><span class="k-out">지출</span><span class="k-in">수입</span></span>`}
        <span class="spacer"></span>
        <span class="jmc-cards"><button type="button" class="jmc-chip${calCard ? "" : " on"}" data-c="">전체</button>${cards.map((c) => `<button type="button" class="jmc-chip${c.id === calCard ? " on" : ""}" data-c="${c.id}" style="--c:${c.color}"><i></i>${esc(c.name)}</button>`).join("")}</span>
      </div>
      <div class="jmc-grid" style="grid-template-rows:auto repeat(${rows}, minmax(58px, 1fr))">`;
    DOW.split("").forEach((w, i) => (html += `<div class="jmc-dow${i === 0 ? " sun" : i === 6 ? " sat" : ""}">${w}</div>`));
    for (let i = 0; i < first.getDay(); i++) html += '<div class="jmc-d out"></div>';
    for (let n = 1; n <= days; n++) {
      const k = `${pre}-${pad(n)}`, v = outs[k] || 0, iv = ins[k] || 0;
      const tip = [v ? `지출 ${won(v)}` : "", iv ? `수입 ${won(iv)}` : ""].filter(Boolean).join(" · ");
      const isToday = k === todayStr();
      html += `<button type="button" class="jmc-d${isToday ? " today" : ""}${k === jDate ? " sel" : ""}" data-d="${k}" style="--a:${max ? (v / max).toFixed(3) : 0}"${tip ? ` title="${tip}"` : ""}>
        <span class="n">${n}${isToday ? "<em>오늘</em>" : ""}</span>
        <span class="vals"><span class="o" data-s="${v ? shortWon(v) : ""}">${v ? v.toLocaleString("ko-KR") : ""}</span>${iv ? `<span class="i" data-s="+${shortWon(iv)}">+${iv.toLocaleString("ko-KR")}</span>` : ""}</span></button>`;
    }
    box.innerHTML = html + "</div>";
    box.querySelectorAll("[data-d]").forEach((b) => (b.onclick = () => setJDate(b.dataset.d)));
    box.querySelectorAll(".jmc-chip").forEach((b) => (b.onclick = () => { calCard = b.dataset.c; store("calCard", calCard); renderMonthCal(); renderSummary(); redrawTrend(); }));
  }
  // calendar tab: app to-dos (with a due date) and project due dates
  function calendarItems(start, end) {
    if (!ready) return [];
    const s = ymd(start), e = ymd(end), out = [];
    const base = { allDay: true, durationEditable: false, backgroundColor: "transparent", borderColor: "transparent", textColor: "var(--text)" };
    local.todos.forEach((t) => {
      if (!t.due || t.due < s || t.due >= e) return;
      const p = projById(t.projectId), r = todoRange(t);
      // a to-do with a time sits in its time slot (dragged and stretched like an event); otherwise on the all-day row
      const when = r ? { allDay: false, start: r.start, end: r.end, durationEditable: true } : { start: t.due };
      out.push({ ...base, ...when, id: "todo|" + t.id, title: t.title, classNames: ["todo-ev", t.done ? "done" : "open"].concat(t.done && t.fail ? ["fail"] : [], r ? ["timed"] : [], t.repeat ? ["rep"] : []),
        extendedProps: { kind: "todo", refId: t.id, color: p ? rootOf(p).color : "var(--text-3)", project: p ? p.name : "", time: t.time || "", bundle: (bundleById(t.groupId) || {}).name || "" } });
    });
    // 반복 할 일: the days still to come show faded, like a repeating event's (each becomes a real to-do when the one before is checked)
    local.todos.forEach((t) => {
      if (!t.repeat || !t.due || (t.nextId && local.todos.some((x) => x.id === t.nextId))) return;
      const p = projById(t.projectId), anchor = t.repeatFrom || t.due;
      let from = t.due, n = t.repeatN || 1;
      for (let i = 0; i < 400; i++) {
        const day = nextRepeatDay(t.repeat, from, anchor, n);
        if (!day || day >= e) break;
        from = day; n++;
        if (day < s || doneRepeatDay(t, day)) continue;
        const r = todoRange({ ...t, due: day });
        const when = r ? { allDay: false, start: r.start, end: r.end } : { start: day };
        out.push({ ...base, ...when, editable: false, id: "todorep|" + t.id + "|" + day, title: t.title, classNames: ["todo-ev", "open", "rep", "rep-ghost"].concat(r ? ["timed"] : []),
          extendedProps: { kind: "todo", refId: t.id, ghost: true, day, color: p ? rootOf(p).color : "var(--text-3)", project: p ? p.name : "", time: t.time || "" } });
      }
    });
    // records look like to-dos on the calendar, without the checkbox
    local.logs.forEach((l) => {
      if (!l.date || l.date < s || l.date >= e) return;
      const p = projById(l.projectId), r = logRange(l);
      const when = r ? { allDay: false, start: r.start, end: r.end, durationEditable: true } : { start: l.date };
      out.push({ ...base, ...when, id: "log|" + l.id, title: l.title, classNames: ["todo-ev", "log-ev", "open"].concat(r ? ["timed"] : []),
        extendedProps: { kind: "log", refId: l.id, color: p ? rootOf(p).color : "var(--text-3)", project: p ? p.name : "", time: l.time || "" } });
    });
    local.projects.forEach((p) => {
      if (!p.due || p.due < s || p.due >= e) return;
      out.push({ ...base, id: "proj|" + p.id, title: `🏁 ${p.name} 마감`, start: p.due, classNames: ["todo-ev", "proj-due", p.status === "done" ? "done" : "open"],
        extendedProps: { kind: "proj", refId: p.id, color: rootOf(p).color } });
    });
    // project steps: ◆ 프로젝트 · 단계 on the all-day row (shown with the 할 일 layer)
    local.projects.forEach((p) => (p.milestones || []).forEach((m) => {
      if (!m.date || m.date < s || m.date >= e) return;
      out.push({ ...base, id: "ms|" + p.id + "|" + m.id, title: `◆ ${p.name} · ${m.title}`, start: m.date, classNames: ["todo-ev", "proj-due", "ms-ev", m.done ? "done" : "open"],
        extendedProps: { kind: "ms", refId: p.id, msId: m.id, color: rootOf(p).color } });
    }));
    return out;
  }
  // move: `at` = { allDay, start, end } from the calendar (a drop on a time slot gives the to-do that time)
  function calItemAction(x, action, date, at) {
    if (x.kind === "todo") {
      const t = local.todos.find((y) => y.id === x.refId);
      if (!t) return;
      if (x.ghost && action === "toggle" && x.day) return checkRepeatDay(t, x.day);
      if (x.ghost) action = "open"; // a day still to come: it opens the repeating to-do it comes from
      if (action === "toggle") return setTodo(t, nextMark(t));
      if (action === "move") {
        const patch = { due: date };
        if (at) {
          if (at.allDay) Object.assign(patch, { time: null, endTime: null });
          else {
            patch.time = hm(at.start);
            const mins = at.end ? (at.end - at.start) / 60000 : 30;
            patch.endTime = at.end && mins !== 30 && ymd(at.end) === date ? hm(at.end) : null;
          }
        }
        setTodo(t, patch);
        return toast(`할 일을 ${Number(date.slice(5, 7))}/${Number(date.slice(8))}${patch.time ? " " + patch.time : ""}로 옮겼어요`);
      }
      // open: the same editor as events, right where you are (프로젝트에서 보기 inside it jumps over)
      if (typeof openTodoEditor === "function") return openTodoEditor(t);
      return openInProjects("todo", t.id);
    }
    if (x.kind === "log") {
      const l = local.logs.find((y) => y.id === x.refId);
      if (!l || action === "toggle") return;
      if (action === "move") {
        const patch = { date };
        if (at) {
          if (at.allDay) Object.assign(patch, { time: null, endTime: null });
          else {
            patch.time = hm(at.start);
            const mins = at.end ? (at.end - at.start) / 60000 : 30;
            patch.endTime = at.end && mins !== 30 && ymd(at.end) === date ? hm(at.end) : null;
          }
        }
        setLog(l, patch);
        return toast(`기록을 ${Number(date.slice(5, 7))}/${Number(date.slice(8))}${patch.time ? " " + patch.time : ""}로 옮겼어요`);
      }
      return typeof openLogEditor === "function" ? openLogEditor(l) : openMemo("log", l);
    }
    const p = projById(x.refId);
    if (!p || action === "toggle") return;
    if (x.kind === "ms" && action === "move") {
      const m = (p.milestones || []).find((y) => y.id === x.msId);
      if (m) { m.date = date; persist("projects"); renderSide(); if (tab === "projects") renderProjectsPage(); }
      return toast("단계 날짜를 옮겼어요");
    }
    if (action === "move") { p.due = date; persist("projects"); renderSide(); return toast("프로젝트 마감일을 옮겼어요"); }
    pjView = "proj"; store("pjView", "proj"); selProject = p.id;
    showTab("projects");
  }
  /* ---------- 🔁 루틴: habits with a target (매일 / 주 N회 / 요일 지정), checked day by day.
     Personal only: never linked to projects, never sent to Google. ---------- */
  const RT_COLORS = ["#4f8cff", "#3ecf8e", "#f5b94a", "#f2667a", "#a78bfa", "#2ec4d6", "#f08a4b", "#ec5c9a"];
  function rtCfg() {
    const r = local.settings.routine && typeof local.settings.routine === "object" ? local.settings.routine : (local.settings.routine = {});
    return { weekStart: r.weekStart === 1 ? 1 : 0, base: r.base || 80, side: r.side !== false, r };
  }
  const rtOrder = () => { const ws = rtCfg().weekStart; return [...Array(7)].map((_, i) => (i + ws) % 7); };
  const rtWeek = (key) => { const d = parseDay(key), ws = rtCfg().weekStart; const s = addDays(d, -((d.getDay() - ws + 7) % 7)); return [...Array(7)].map((_, i) => ymd(addDays(s, i))); };
  const rtActive = () => local.routines.filter((r) => !r.paused);
  const rtDone = (r, key) => (r.done || []).includes(key);
  // first day a routine counts from: the (local) day it was made, or an earlier day checked by hand
  const rtStart = (r) => [r.created ? ymd(new Date(r.created)) : "", ...(r.done || [])].filter(Boolean).sort()[0] || "";
  const rtDue = (r, key) => r.type !== "days" || (r.days || []).includes(parseDay(key).getDay());
  const rtGoal = (r) => (r.type === "daily" ? 7 : r.type === "weekly" ? r.n || 1 : (r.days || []).length);
  const rtWeekDone = (r, week) => Math.min(rtGoal(r), week.filter((k) => rtDone(r, k) && rtDue(r, k)).length);
  const rtTargetText = (r) => r.type === "daily" ? "매일" : r.type === "weekly" ? `주 ${r.n || 1}회` : rtOrder().filter((d) => (r.days || []).includes(d)).map((d) => DOW[d]).join("·") || "요일 없음";
  function rtStreak(r) {
    const t0 = todayStr(), c0 = rtStart(r);
    if (r.type === "weekly") {
      let n = 0, wk = rtWeek(t0);
      if (rtWeekDone(r, wk) >= rtGoal(r)) n++;
      for (let i = 0; i < 520; i++) {
        wk = rtWeek(ymd(addDays(parseDay(wk[0]), -1)));
        if (c0 && wk[6] < c0) break;
        if (rtWeekDone(r, wk) >= rtGoal(r)) n++; else break;
      }
      return { n, unit: "주" };
    }
    let n = 0, d = parseDay(t0);
    if (!rtDone(r, t0)) d = addDays(d, -1); // today still open doesn't break the streak
    for (let i = 0; i < 3650; i++, d = addDays(d, -1)) {
      const k = ymd(d);
      if (c0 && k < c0 && !rtDone(r, k)) break;
      if (!rtDue(r, k)) continue;
      if (rtDone(r, k)) n++; else break;
    }
    return { n, unit: "일" };
  }
  function rtWeekRate(week, list = rtActive()) {
    let done = 0, goal = 0;
    list.forEach((r) => { if (rtStart(r) > week[6]) return; goal += rtGoal(r); done += rtWeekDone(r, week); });
    return { done, goal, pct: goal ? Math.round((done / goal) * 100) : null };
  }
  // 한 달 모아보기: done / expected so far this month
  function routineMonthRate(y, m) {
    const list = rtActive();
    if (!list.length) return null;
    const t0 = todayStr(), last = new Date(y, m + 1, 0).getDate();
    let done = 0, goal = 0;
    list.forEach((r) => {
      const c0 = rtStart(r);
      let g = 0, dn = 0, el = 0;
      for (let n = 1; n <= last; n++) {
        const k = `${y}-${pad(m + 1)}-${pad(n)}`;
        if (k > t0) break;
        if (c0 && k < c0) continue;
        el++;
        if (r.type !== "weekly" && rtDue(r, k)) g++;
        if (rtDone(r, k) && rtDue(r, k)) dn++;
      }
      if (r.type === "weekly") g = Math.round(((r.n || 1) * el) / 7);
      goal += g; done += Math.min(dn, g);
    });
    return { done, goal };
  }
  function routinesDoneOn(key) {
    const list = local.routines.filter((r) => rtDone(r, key));
    return list.length ? [`루틴 ✓ ${list.map((r) => r.name).join(", ")}`] : [];
  }
  function rtToggle(r, key) {
    r.done = r.done || [];
    const i = r.done.indexOf(key);
    if (i >= 0) r.done.splice(i, 1); else r.done.push(key);
    persist("routines");
    renderSideRoutines();
    if (tab === "journal" && jMode === "routine") renderRoutines();
  }
  // sidebar 「오늘」: today's routines as chips (click = done / undo)
  function renderSideRoutines() {
    const box = $("sideRoutines");
    if (!box || !ready) return;
    const t0 = todayStr();
    const list = rtActive().filter((r) => rtDue(r, t0));
    const show = rtCfg().side && list.length > 0;
    box.classList.toggle("hidden", !show);
    box.innerHTML = "";
    if (!show) return;
    box.innerHTML = `<div class="srt-h">🔁 오늘 루틴<span>${list.filter((r) => rtDone(r, t0)).length}/${list.length}</span></div><div class="srt-chips"></div>`;
    const wrap = box.querySelector(".srt-chips");
    list.forEach((r) => {
      const on = rtDone(r, t0);
      const b = btn((on ? "✓ " : "") + r.name, "srt-chip" + (on ? " on" : ""), () => rtToggle(r, t0));
      b.style.setProperty("--c", r.color);
      b.title = `${r.name} · ${rtTargetText(r)}\n${on ? "누르면 완료 취소" : "누르면 완료"}`;
      wrap.appendChild(b);
    });
  }
  // target picker: [매일 | 주 N회 | 요일 지정] (+ − N + / day toggles)
  function rtTargetCtl(st) {
    const w = document.createElement("span");
    w.className = "rt-target";
    const draw = () => {
      w.innerHTML = "";
      w.appendChild(seg([["daily", "매일"], ["weekly", "주 N회"], ["days", "요일 지정"]], st.type, (k) => { st.type = k; if (k === "days" && !(st.days || []).length) st.days = [1, 3, 5]; draw(); }, "목표"));
      if (st.type === "weekly") {
        const n = document.createElement("span");
        n.className = "rt-n";
        n.appendChild(btn("−", "rt-step", () => { st.n = Math.max(1, (st.n || 3) - 1); draw(); }));
        n.insertAdjacentHTML("beforeend", `<b>${st.n || 3}회</b>`);
        n.appendChild(btn("＋", "rt-step", () => { st.n = Math.min(7, (st.n || 3) + 1); draw(); }));
        w.appendChild(n);
      }
      if (st.type === "days") {
        const d = document.createElement("span");
        d.className = "rt-days";
        rtOrder().forEach((i) => d.appendChild(btn(DOW[i], "rt-day" + ((st.days || []).includes(i) ? " on" : ""), () => {
          st.days = (st.days || []).includes(i) ? st.days.filter((x) => x !== i) : [...(st.days || []), i]; draw();
        })));
        w.appendChild(d);
      }
    };
    draw();
    return w;
  }
  function rtColorBtn(st) {
    const b = btn("", "rt-color", () => { st.color = RT_COLORS[(RT_COLORS.indexOf(st.color) + 1) % RT_COLORS.length]; b.style.setProperty("--c", st.color); });
    b.style.setProperty("--c", st.color);
    b.title = "색 바꾸기 (누를 때마다 다음 색)";
    return b;
  }
  const rtNorm = (st) => ({ type: st.type, n: st.type === "weekly" ? st.n || 3 : null, days: st.type === "days" ? [...(st.days || [])].sort() : [] });
  let rtAddSt = null, rtPausedOpen = false;
  function rtPop(anchor, fill) {
    document.querySelectorAll(".rt-pop").forEach((x) => x.remove());
    const pop = document.createElement("div");
    pop.className = "rt-pop";
    const close = () => { pop.remove(); document.removeEventListener("pointerdown", outside, true); };
    const outside = (e) => { if (!pop.contains(e.target) && !e.target.closest(".dd-menu")) close(); };
    fill(pop, close);
    pop.onkeydown = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(r.right - pop.offsetWidth, innerWidth - pop.offsetWidth - 8)) + "px";
    pop.style.top = Math.min(r.bottom + 6, innerHeight - pop.offsetHeight - 8) + "px";
    setTimeout(() => document.addEventListener("pointerdown", outside, true), 0);
  }
  function rtMenu(anchor, r) {
    rtPop(anchor, (pop, close) => {
      const edit = btn("✏️ 이름 · 목표 바꾸기", "rt-mi", () => {
        const st = { type: r.type, n: r.n || 3, days: [...(r.days || [])], color: r.color };
        pop.innerHTML = "";
        pop.classList.add("edit");
        const nm = document.createElement("input");
        nm.className = "input"; nm.maxLength = 30; nm.value = r.name;
        const row = document.createElement("div"); row.className = "rt-pop-row";
        row.appendChild(rtColorBtn(st)); row.appendChild(nm);
        pop.appendChild(row);
        pop.appendChild(rtTargetCtl(st));
        const act = document.createElement("div"); act.className = "mp-row";
        act.innerHTML = '<span class="spacer"></span>';
        act.appendChild(btn("취소", "btn-ghost small", close));
        act.appendChild(btn("저장", "btn-primary small", () => {
          const v = nm.value.trim();
          if (!v) return nm.focus();
          Object.assign(r, { name: v, color: st.color }, rtNorm(st));
          persist("routines"); close(); renderRoutines(); renderSideRoutines();
        }));
        pop.appendChild(act);
        nm.onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) act.lastChild.click(); };
        nm.focus(); nm.select();
      });
      const pause = btn(r.paused ? "▶ 다시 시작" : "⏸ 정지", "rt-mi", () => { r.paused = !r.paused; persist("routines"); close(); renderRoutines(); renderSideRoutines(); });
      const del = btn("🗑 삭제", "rt-mi danger", () => armDelete(del, () => { local.routines = local.routines.filter((x) => x !== r); persist("routines"); close(); renderRoutines(); renderSideRoutines(); }));
      pop.append(edit, pause, del);
      pop.insertAdjacentHTML("beforeend", '<div class="rt-mi-note">정지하면 기록은 남고 달성률·사이드바에서만 빠져요</div>');
    });
  }
  function rtChart(weeks, base) {
    const W = 320, H = 160, L = 30, R = 10, T = 14, B = 22;
    const xs = (i) => L + (i * (W - L - R)) / (weeks.length - 1);
    const ys = (p) => T + (1 - p / 100) * (H - T - B);
    const pts = weeks.map((w, i) => [i, rtWeekRate(w).pct]).filter(([, p]) => p != null);
    const path = pts.map(([i, p], j) => `${j ? "L" : "M"}${xs(i).toFixed(1)},${ys(p).toFixed(1)}`).join("");
    return `<svg viewBox="0 0 ${W} ${H}" class="rt-chart" role="img" aria-label="최근 8주 루틴 달성률">` +
      [0, 50, 100].map((v) => `<line x1="${L}" x2="${W - R}" y1="${ys(v)}" y2="${ys(v)}" class="gl"/><text x="${L - 6}" y="${ys(v) + 3.5}" class="ax" text-anchor="end">${v}</text>`).join("") +
      `<line x1="${L}" x2="${W - R}" y1="${ys(base)}" y2="${ys(base)}" class="base"/><text x="${W - R}" y="${ys(base) - 5}" class="bt" text-anchor="end">목표 ${base}%</text>` +
      (pts.length > 1 ? `<path d="${path}" class="ln"/>` : "") +
      pts.map(([i, p]) => `<circle cx="${xs(i)}" cy="${ys(p)}" r="${i === weeks.length - 1 ? 4.5 : 3.2}" class="pt${p >= base ? " ok" : ""}${i === weeks.length - 1 ? " cur" : ""}"><title>${md(weeks[i][0])}–${md(weeks[i][6])} · ${p}%</title></circle>`).join("") +
      weeks.map((w, i) => `<text x="${xs(i)}" y="${H - 6}" class="ax" text-anchor="middle">${md(w[0])}</text>`).join("") + "</svg>";
  }
  function renderRoutines() {
    const box = $("jRoutine");
    if (!box) return;
    const t0 = todayStr(), week = rtWeek(jDate), cfg = rtCfg();
    const act = rtActive(), paused = local.routines.filter((r) => r.paused);
    const wr = rtWeekRate(week, act);
    box.innerHTML = "";
    // left: add row + this week's grid
    const left = document.createElement("section");
    left.className = "card rt-main";
    left.innerHTML = `<div class="rt-head"><span class="card-title">${week.includes(t0) ? "이번 주" : `${md(week[0])} 주`} 루틴</span><span class="muted">${md(week[0])} – ${md(week[6])}<span class="rt-hint"> · 칸을 누르면 체크</span></span></div>`;
    if (!rtAddSt) rtAddSt = { type: "daily", n: 3, days: [1, 3, 5], color: RT_COLORS[local.routines.length % RT_COLORS.length] };
    const st = rtAddSt;
    const form = document.createElement("form");
    form.className = "rt-add";
    form.appendChild(rtColorBtn(st));
    const inp = document.createElement("input");
    inp.className = "input rt-in"; inp.maxLength = 30; inp.placeholder = "새 루틴 (예: 물 2L, 스트레칭, 영어 단어)";
    form.appendChild(inp);
    form.appendChild(rtTargetCtl(st));
    form.appendChild(Object.assign(document.createElement("button"), { type: "submit", className: "btn-primary small", textContent: "＋ 추가" }));
    form.onsubmit = (e) => {
      e.preventDefault();
      const name = inp.value.trim();
      if (!name) return inp.focus();
      local.routines.push({ id: uid(), name, color: st.color, ...rtNorm(st), paused: false, done: [], created: new Date().toISOString() });
      rtAddSt = null;
      persist("routines"); renderRoutines(); renderSideRoutines();
      const again = document.querySelector("#jRoutine .rt-in"); if (again) again.focus();
    };
    inp.onkeydown = (e) => { if (e.key === "Enter" && e.isComposing) e.preventDefault(); };
    left.appendChild(form);
    const grid = document.createElement("div");
    grid.className = "rt-grid";
    grid.innerHTML = `<div class="rt-row rt-hrow"><span class="rt-name muted">루틴</span>${week.map((k) => { const d = parseDay(k); return `<span class="rt-dh${k === t0 ? " today" : ""}${d.getDay() === 0 ? " sun" : d.getDay() === 6 ? " sat" : ""}">${DOW[d.getDay()]}<em>${d.getDate()}</em></span>`; }).join("")}<span class="rt-wk muted">이번 주</span><span class="rt-st muted">연속</span><span></span></div>`;
    act.forEach((r) => {
      const row = document.createElement("div");
      row.className = "rt-row";
      row.style.setProperty("--c", r.color);
      const wd = rtWeekDone(r, week), g = rtGoal(r), s = rtStreak(r);
      row.innerHTML = `<span class="rt-name"><i class="rt-dot"></i><span class="nm"></span><small>${rtTargetText(r)}</small></span>`;
      row.querySelector(".nm").textContent = r.name;
      week.forEach((k) => {
        const due = rtDue(r, k), on = rtDone(r, k), fut = k > t0;
        const b = btn(on ? "✓" : "", "rt-cell" + (on ? " on" : "") + (due ? "" : " off") + (k === t0 ? " today" : "") + (fut ? " fut" : ""), () => {
          if (fut) return toast("아직 오지 않은 날이에요", true);
          rtToggle(r, k);
        });
        b.title = `${md(k)} (${DOW[parseDay(k).getDay()]})${on ? " · 완료" : due ? "" : " · 목표 요일 아님"}`;
        row.appendChild(b);
      });
      row.insertAdjacentHTML("beforeend", `<span class="rt-wk${wd >= g ? " full" : ""}"><b>${wd}</b>/${g}</span><span class="rt-st${s.n ? " on" : ""}">${s.n ? `🔥 ${s.n}${s.unit}` : "–"}</span>`);
      const more = btn("⋯", "icon-btn rt-more", () => rtMenu(more, r));
      more.title = "이름·목표 바꾸기 · 정지 · 삭제";
      row.appendChild(more);
      grid.appendChild(row);
    });
    if (!act.length) grid.insertAdjacentHTML("beforeend", `<div class="rt-empty muted">${paused.length ? "진행 중인 루틴이 없어요. 아래 정지된 루틴을 다시 시작하거나 새로 추가해 보세요." : "아직 루틴이 없어요. 위에서 이름과 목표(매일 · 주 N회 · 요일 지정)를 정해 추가해 보세요."}</div>`);
    left.appendChild(grid);
    if (paused.length) {
      const pz = document.createElement("div");
      pz.className = "rt-paused" + (rtPausedOpen ? " open" : "");
      pz.appendChild(btn(`${rtPausedOpen ? "▾" : "▸"} 정지된 루틴 ${paused.length}개`, "link-btn rt-pz-h", () => { rtPausedOpen = !rtPausedOpen; renderRoutines(); }));
      if (rtPausedOpen) {
        const ul = document.createElement("ul");
        paused.forEach((r) => {
          const li = document.createElement("li");
          li.style.setProperty("--c", r.color);
          li.innerHTML = `<i class="rt-dot"></i><span class="nm"></span><small class="muted">${rtTargetText(r)} · 총 ${(r.done || []).length}회</small><span class="spacer"></span>`;
          li.querySelector(".nm").textContent = r.name;
          li.appendChild(btn("▶ 다시 시작", "btn-ghost small", () => { r.paused = false; persist("routines"); renderRoutines(); renderSideRoutines(); }));
          const del = btn("삭제", "btn-danger small", () => armDelete(del, () => { local.routines = local.routines.filter((x) => x !== r); persist("routines"); renderRoutines(); }));
          li.appendChild(del);
          ul.appendChild(li);
        });
        pz.appendChild(ul);
      }
      left.appendChild(pz);
    }
    // right: this week's rate + the last 8 weeks
    const right = document.createElement("div");
    right.className = "rt-side";
    const pc = wr.pct;
    right.innerHTML = `<section class="card rt-rate"><div class="dt-lbl">${week.includes(t0) ? "이번 주" : "이 주"} 달성률</div>
        <div class="rt-big${pc != null && pc >= cfg.base ? " ok" : ""}">${pc != null ? pc : "–"}<small>%</small></div>
        <div class="rt-prog ${pc == null ? "" : pc < 30 ? "lv-lo" : pc < 70 ? "lv-mid" : "lv-hi"}"><i style="width:${pc || 0}%"></i><b style="left:${cfg.base}%" title="기준선 ${cfg.base}%"></b></div>
        <div class="dt-sub">${wr.goal ? `${wr.done} / ${wr.goal}회 완료 · 기준선 ${cfg.base}%` : "루틴을 추가하면 여기에 보여요"}</div>
        <ul class="rt-per">${act.map((r) => { const g = rtGoal(r), d = rtWeekDone(r, week); return `<li style="--c:${r.color}"><span class="nm">${esc(r.name)}</span><span class="bar"><i style="width:${g ? (d / g) * 100 : 0}%"></i></span><b>${d}/${g}</b></li>`; }).join("")}</ul></section>
      <section class="card rt-trend"><div class="dt-lbl">최근 8주 <span class="muted">주별 달성률</span></div>${rtChart([...Array(8)].map((_, i) => rtWeek(ymd(addDays(parseDay(week[0]), -7 * (7 - i))))), cfg.base)}</section>`;
    box.append(left, right);
  }
  /* ---------- public ---------- */
  function applyLoaded(name, v) {
    if (name === "assets") {
      const ao = v && typeof v === "object" && !Array.isArray(v) ? v : {};
      local.assets = { accounts: Array.isArray(ao.accounts) ? ao.accounts : [], snaps: Array.isArray(ao.snaps) ? ao.snaps : [], goals: Array.isArray(ao.goals) ? ao.goals : [] };
    } else if (name === "journal") local.journal = v && typeof v === "object" && !Array.isArray(v) ? v : {};
    else if (name === "settings") {
      const s = v && typeof v === "object" ? v : {};
      const seed = (rows, extra = () => ({})) => rows.map(([n, color, ...rest]) => ({ id: uid(), name: n, color, deleted: false, ...extra(rest) }));
      local.settings = {
        ...s,
        categories: Array.isArray(s.categories) ? s.categories : seed(DEFAULT_CATS),
        cards: Array.isArray(s.cards) ? s.cards : seed(DEFAULT_CARDS, ([type, cycleStart, payDay]) => ({ type, cycleStart, payDay })),
        expCats: Array.isArray(s.expCats) ? s.expCats : seed(DEFAULT_EXP_CATS),
        groups: Array.isArray(s.groups) ? s.groups : [], // affiliations are only ever created by the user
      };
    } else local[name] = Array.isArray(v) ? v : [];
  }
  async function init() {
    if (ready) return;
    const names = ["projects", "todos", "logs", "journal", "settings", "expenses", "assets", "routines"];
    const vals = await Promise.all(names.map((n) => call("local_load", n).catch(() => null)));
    names.forEach((n, i) => { applyLoaded(n, vals[i]); base[n] = clone(vals[i]); });
    const s = vals[4] && typeof vals[4] === "object" ? vals[4] : {};
    if (!Array.isArray(s.categories) || !Array.isArray(s.cards) || !Array.isArray(s.expCats)) persist("settings");
    stamps = (await call("local_stamps").catch(() => null)) || {};
    setInterval(checkExternal, 20000);
    window.addEventListener("focus", checkExternal);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) checkExternal(); });
    new Set(local.projects.map(parentOf).filter(Boolean)).forEach(renumber);
    syncColors();
    renumberRoots();
    migrateTimeBlocks();
    migrateBundles();
    if (!local.projects.length) {
      // first run: turn project names already used on events into projects
      const seen = store("projects") || [];
      seen.forEach((n) => addProject(n, false));
      if (seen.length) persist("projects");
    }
    ready = true;
    if (typeof calendar !== "undefined" && calendar) { const src = calendar.getEventSourceById("local"); if (src) src.refetch(); }
    if (typeof loadToday === "function") loadToday(); // the sidebar's 오늘 was drawn before to-dos and records were loaded
    renderProjectList();
    renderSide();
    initCalMemo();
    showTab("calendar");
  }
  // the sidebar mini calendar always moves the date of the tab you're on (never jumps to another tab)
  function onMiniDate(d) {
    if (tab === "journal") return setJDate(d);
    if (tab === "memo") return setCalMemoDay(d);
    if (tab === "projects") {
      if (pjView === "proj" && selProject && projCal) { projCal.gotoDate(d); pjDay = d; return renderMini(); }
      // 대시보드 · 목록 · 프로젝트 카드: that day's to-dos and memos (the same day again: all of them)
      pjDay = pjDay === d && pjView === "items" ? null : d;
      return smooth(() => { pjView = "items"; store("pjView", "items"); memoOpen = null; selTodo = null; renderProjectsPage(); renderSide(); renderMini(); });
    }
    calendar.gotoDate(d);
    if (calMemoOn) setCalMemoDay(d);
  }
  function refresh() {
    eventsCache = null;
    if (tab === "projects") renderProjectsPage();
    if (tab === "journal" && jMode === "diary") renderJEntry();
  }

  // calendar day panel: to-dos and project deadlines due in the next `days` days after `fromKey`
  function upcoming(fromKey, days) {
    if (!ready) return [];
    const end = ymd(addDays(parseDay(fromKey), days)), out = [];
    local.todos.forEach((t) => {
      if (t.done || !t.due || t.due <= fromKey || t.due > end) return;
      const p = projById(t.projectId);
      out.push({ due: t.due, title: t.title, project: p ? p.name : "", color: p ? rootOf(p).color : "#8a94a8", ref: { kind: "todo", refId: t.id } });
    });
    local.projects.forEach((p) => {
      if (p.status === "done" || !p.due || p.due <= fromKey || p.due > end) return;
      out.push({ due: p.due, title: `🏁 ${p.name} 마감`, project: "", color: rootOf(p).color, ref: { kind: "proj", refId: p.id } });
    });
    return out.sort((a, b) => a.due.localeCompare(b.due)).map((x) => ({ ...x, when: dueInfo(x.due, false).text }));
  }

  // the event editor's "할 일 / 기록" modes save through here
  function saveItem(kind, d, existing) {
    const p = d.project ? findProject(d.project) || addProject(d.project) : null;
    const projectId = p ? p.id : null;
    if (kind === "log") {
      if (existing) { setLog(existing, { title: d.title, date: d.date, time: d.time, endTime: d.endTime, projectId, memo: d.memo }); return existing; }
      return addLog({ ...d, projectId });
    }
    if (existing) {
      const patch = { title: d.title, due: d.date, time: d.time || null, endTime: d.time ? d.endTime || null : null, projectId, memo: d.memo };
      if ("repeat" in d && (d.repeat || null) !== (existing.repeat || null)) Object.assign(patch, { repeat: d.repeat || null, repeatFrom: d.date || null, repeatN: 1 });
      if ("done" in d && !!d.done !== !!existing.done) patch.done = !!d.done;
      setTodo(existing, patch);
      return existing;
    }
    const t = { id: uid(), title: d.title, done: false, doneAt: null, due: d.date, time: d.time || null, endTime: d.time ? d.endTime || null : null, projectId, category: null, memo: d.memo || "", created: new Date().toISOString() };
    if (d.repeat) Object.assign(t, { repeat: d.repeat, repeatFrom: d.date, repeatN: 1 });
    local.todos.push(t);
    persist("todos"); renderProjectsPage(); renderSide();
    return t;
  }
  // 할 일 ⇄ 기록: the same title, memo, project and category, moved to the other list (the due date becomes the record's date and back)
  function convertItem(from, x) {
    if (!x) return null;
    if (memoOpen && memoOpen.item === x) closeMemo();
    let out;
    if (from === "todo") {
      out = { id: x.id, title: x.title, date: x.due || todayStr(), time: x.time || null, endTime: x.time ? x.endTime || null : null,
        projectId: x.projectId || null, category: x.category || null, memo: x.memo || "", created: x.created || new Date().toISOString() };
      local.todos = local.todos.filter((t) => t !== x); local.logs.push(out);
    } else {
      out = { id: x.id, title: x.title, done: false, doneAt: null, due: x.date || "", time: x.time || null, endTime: x.time ? x.endTime || null : null,
        projectId: x.projectId || null, category: x.category || null, msId: null, memo: x.memo || "", created: x.created || new Date().toISOString() };
      local.logs = local.logs.filter((l) => l !== x); local.todos.push(out);
    }
    persist("todos"); persist("logs");
    renderProjectsPage(); renderSide();
    return out;
  }
  // a row's ⇄ button; the toast offers to undo it
  function convertWithUndo(from, x) {
    const before = { ...x };
    const y = convertItem(from, x);
    if (!y) return;
    const to = from === "todo" ? "log" : "todo";
    const back = () => {
      const z = convertItem(to, y);
      // back exactly as it was (an undated to-do stays undated, a done one stays done, it goes back into its bundle)
      if (z) Object.assign(z, from === "todo"
        ? { due: before.due || "", done: !!before.done, doneAt: before.doneAt || null, msId: before.msId || null, groupId: before.groupId || null, gOrder: before.gOrder }
        : { date: before.date });
      persist(from === "todo" ? "todos" : "logs"); renderProjectsPage(); renderSide();
      if (typeof calendar !== "undefined" && calendar) calendar.refetchEvents();
    };
    if (typeof calendar !== "undefined" && calendar) calendar.refetchEvents();
    toast(from === "todo" ? "기록으로 바꿨어요" : "할 일로 바꿨어요", false, { label: "되돌리기", fn: back });
  }
  // a small menu under a button: [{ label, fn }]
  function rowMenu(anchor, items) {
    document.querySelectorAll(".row-menu").forEach((m) => m.remove());
    const m = document.createElement("div");
    m.className = "row-menu";
    items.forEach((it) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = it.label;
      b.onclick = (e) => { e.stopPropagation(); m.remove(); it.fn(); };
      m.appendChild(b);
    });
    document.body.appendChild(m);
    const r = anchor.getBoundingClientRect(), h = m.offsetHeight;
    m.style.top = (r.bottom + 4 + h > innerHeight - 8 ? r.top - 4 - h : r.bottom + 4) + "px";
    m.style.right = Math.max(8, innerWidth - r.right) + "px";
    const off = (e) => { if (!m.contains(e.target)) { m.remove(); document.removeEventListener("pointerdown", off, true); document.removeEventListener("keydown", esc, true); } };
    const esc = (e) => { if (e.key === "Escape") { e.stopPropagation(); off({ target: document.body }); } };
    setTimeout(() => { document.addEventListener("pointerdown", off, true); document.addEventListener("keydown", esc, true); });
  }
  function swapBtn(from, x) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "tswap";
    b.title = from === "todo" ? "기록으로 바꾸기" : "할 일로 바꾸기"; b.textContent = "⇄";
    b.onclick = (e) => { e.stopPropagation(); convertWithUndo(from, x); };
    return b;
  }
  // 일기: swipe left = next day, right = the day before (a finger on the phone, two fingers on a PC trackpad)
  function setupDiarySwipe() {
    const pane = $("jDiary");
    if (!pane || pane.dataset.swipe) return;
    pane.dataset.swipe = "1";
    const typing = (el) => el && el.closest && el.closest("input, textarea, select, [contenteditable], .dd-menu");
    const go = (dir) => {
      if (jMode !== "diary" || $("page-journal").classList.contains("hidden")) return;
      const anim = store("motion") !== "off";
      if (anim) { pane.classList.remove("swipe-l", "swipe-r"); void pane.offsetWidth; pane.classList.add(dir > 0 ? "swipe-l" : "swipe-r"); }
      $(dir > 0 ? "jNext" : "jPrev").click();
    };
    let sx = 0, sy = 0, on = false;
    pane.addEventListener("touchstart", (e) => {
      on = e.touches.length === 1 && !typing(e.target);
      if (on) { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }
    }, { passive: true });
    pane.addEventListener("touchend", (e) => {
      if (!on) return; on = false;
      const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy;
      if (Math.abs(dx) >= 60 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? 1 : -1);
    }, { passive: true });
    // trackpad: add up the sideways scroll; one step per gesture (a short pause ends it)
    let acc = 0, fired = false, quiet = null;
    pane.addEventListener("wheel", (e) => {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || typing(e.target)) return;
      e.preventDefault();
      clearTimeout(quiet); quiet = setTimeout(() => { acc = 0; fired = false; }, 220);
      if (fired) return;
      acc += e.deltaX;
      if (Math.abs(acc) >= 90) { fired = true; go(acc > 0 ? 1 : -1); }
    }, { passive: false });
  }
  function logById(id) { return local.logs.find((l) => l.id === id); }
  function todoById(id) { return local.todos.find((t) => t.id === id); }
  function deleteTodo(t) {
    local.todos = local.todos.filter((x) => x !== t);
    if (memoOpen && memoOpen.item === t) closeMemo();
    persist("todos"); renderProjectsPage(); renderSide();
  }
  // jump to a to-do / record in the projects tab: its project (or 할 일 · 기록 for a general one) with its memo drawer
  function openInProjects(kind, id) {
    const x = kind === "todo" ? todoById(id) : logById(id);
    if (!x) return;
    // a record with no project isn't listed in 프로젝트·할 일 (only its memo is, in 메모 모아보기)
    if (kind === "log" && !projById(x.projectId)) return openMemoOf("log", id);
    if (projById(x.projectId)) { pjView = "proj"; selProject = x.projectId; } else pjView = "items";
    store("pjView", pjView);
    showTab("projects");
    openMemo(kind, x, true);
  }

  // phone back button: close what is open here / go one level up; false = nothing left to go up from
  function back() {
    const open = (id) => $(id) && !$(id).classList.contains("hidden");
    if (open("settingsOverlay")) { closeSettings(); return true; }
    if (open("assetOverlay")) { closeAssetEditor(); return true; }
    if (tab === "memo" && phoneMemo) { closeMemo(); return true; }
    if (memoOpen && !inColl()) { closeMemo(); return true; }
    if (tab === "calendar" && calMemoOn) { setCalMemo(false); return true; }
    if (tab === "projects") {
      if (pjView === "proj" && selProject) { goGrid(); return true; }
      if (pjView !== "items") { setPjView("items"); return true; }
    }
    if (tab === "journal") {
      if (jMode === "diary" && jView === "month") { setJView("day"); return true; }
      if (jMode !== "diary") { setJMode("diary"); return true; }
    }
    return false;
  }
  window.Workspace = {
    back, convertItem,
    flushAll: () => ["journal", "todos", "logs", "projects", "expenses", "settings", "assets", "routines"].forEach(flush),
    resave: (name) => persist(name, 0),
    checkNow: () => checkExternal(),
    renderCalMemo, openMemoOf, get calMemoOn() { return calMemoOn; },
    init, showTab, onMiniDate, refresh, miniInfo, dropdown, calendarItems, calItemAction, upcoming, saveItem, deleteLog, logById, todoById, deleteTodo, openInProjects,
    projectName: (id) => { const p = projById(id); return p ? p.name : ""; },
    get tab() { return tab; },
    projectNames: () => local.projects.map((p) => p.name),
    projectColors: () => Object.fromEntries(local.projects.map((p) => [p.name, rootOf(p).color])),
    canonical: (name) => { const p = name && findProject(name); return p ? p.name : name; },
    ensureProject: (name) => { if (ready && name && !findProject(name)) addProject(name); },
  };

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("#tabs button").forEach((b) => (b.onclick = () => { if (b.dataset.tab === "projects") selProject = null; showTab(b.dataset.tab); }));
    document.querySelectorAll("#pjMode button").forEach((b) => (b.onclick = () => setPjView(b.dataset.v)));
    $("settingsBtn").onclick = () => openSettings("todo");
    $("calSettingsBtn").onclick = () => openSettings("accent");
    $("jSettingsBtn").onclick = () => (jMode === "assets" ? openAssetEditor("balance") : openSettings(jMode === "diary" ? "diary" : jMode === "routine" ? "routine" : "money"));
    $("newProjectBtn").onclick = newProjectFlow;
    $("sideNewProject").onclick = newProjectFlow;

    const byMonth = () => jMode === "assets" || jMode === "money" || (jMode === "diary" && jView === "month");
    const jStep = () => (jMode === "routine" ? 7 : 1); // routines move a week at a time
    $("jPrev").onclick = () => (byMonth() ? shiftMonth(-1) : setJDate(ymd(addDays(parseDay(jDate), -jStep()))));
    $("jNext").onclick = () => (byMonth() ? shiftMonth(1) : setJDate(ymd(addDays(parseDay(jDate), jStep()))));
    setupDiarySwipe();
    $("jMonthBtn").onclick = () => setJView(jView === "month" ? "day" : "month");
    // diary fields: kept as you type; Enter = a new line, Ctrl+Enter saves and writes the diary on the right
    const field = (id, key, norm) => {
      const el = $(id), area = el.tagName === "TEXTAREA";
      // times are saved as soon as they read as a time (the field is tidied to HH:MM when it loses focus)
      el.addEventListener("input", () => {
        if (!norm) updateEntry({ [key]: el.value }); else if (!el.value.trim() || normTime(el.value)) updateEntry({ [key]: el.value.trim() ? normTime(el.value) : null });
        if (id === "jLine") growArea(el, 3);
      });
      const commit = () => {
        if (norm) { const v = el.value.trim() ? normTime(el.value) : null; el.value = v || ""; updateEntry({ [key]: v }); const e = curEntry(); $("jSleepLen").textContent = sleepMins(e) != null ? `😴 ${hmLen(sleepMins(e))}` : ""; }
        commitDiary();
      };
      el.addEventListener("blur", commit);
      el.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
        if (e.ctrlKey || e.metaKey) {
          // Ctrl+Enter: 저장 (the cursor stays, so you can write on)
          e.preventDefault(); e.stopPropagation();
          commit(); toast("일기를 저장했어요");
          return;
        }
        if (area) return; // Enter: a new line
        e.preventDefault(); el.blur();
      });
    };
    // every add-by-typing box (할 일, 기록, 소속, 습관, 지출…) gets a 저장 button that does what Enter does
    const formSave = (f) => {
      if (f.id === "eventForm" || f.querySelector('button:not([type="button"]), input[type="submit"]')) return;
      const b = document.createElement("button");
      b.type = "submit"; b.className = "btn-primary small form-save"; b.textContent = "저장"; b.title = "입력한 내용 저장 (Enter · Ctrl+Enter)";
      f.appendChild(b);
    };
    let fsQueued = false;
    new MutationObserver(() => {
      if (fsQueued) return; fsQueued = true;
      queueMicrotask(() => { fsQueued = false; document.querySelectorAll("form").forEach(formSave); });
    }).observe(document.body, { childList: true, subtree: true });
    document.querySelectorAll("form").forEach(formSave);
    field("jLine", "line"); field("jFrom", "from"); field("jSong", "song"); field("jSongFrom", "songFrom");
    field("jBed", "bed", true); field("jWake", "wake", true); field("jText", "text");
    window.addEventListener("resize", () => { if (tab === "journal" && jMode === "diary") growAll(); });
    $("jToday").onclick = () => setJDate(todayStr());
    document.querySelectorAll("#jMode button").forEach((b) => (b.onclick = () => setJMode(b.dataset.m)));
    // time grid: Delete removes the selected block, Esc deselects
    document.addEventListener("keydown", (e) => {
      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName) || e.ctrlKey || e.altKey || e.metaKey) return;
      if (!$("modalOverlay").classList.contains("hidden") || ($("settingsOverlay") && !$("settingsOverlay").classList.contains("hidden"))) return;
      if ($("assetOverlay") && !$("assetOverlay").classList.contains("hidden")) return;
      // ledger / assets: ← → move a month
      if (tab === "journal" && jMode !== "routine" && (jMode !== "diary" || jView === "month") && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { e.preventDefault(); return shiftMonth(e.key === "ArrowLeft" ? -1 : 1); }
      if (tgKill && (e.key === "Delete" || e.key === "Backspace") && tgKill()) e.preventDefault();
    });
    window.addEventListener("beforeunload", () => { flush("journal"); flush("todos"); flush("logs"); flush("projects"); flush("expenses"); flush("settings"); flush("assets"); flush("routines"); });
  });
})();
