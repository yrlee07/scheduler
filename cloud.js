/* Phone / web version, connected:
 *  - app data: the same *.json files the PC app keeps in OneDrive, read and written through Microsoft Graph
 *    (so PC1, PC2 and the phone share one data set; nothing goes to any other server)
 *  - events: Google Calendar straight from the browser (Google Identity Services token)
 * Turned on when config.js has the two client IDs. Without them the web version keeps data on the device only. */
(function () {
  const C = window.SCHED_CONFIG || {};
  const on = !!(C.msClientId && C.googleClientId);
  const K = "sched.cloud.";
  const get = (k) => { try { return JSON.parse(localStorage.getItem(K + k)); } catch { return null; } };
  const set = (k, v) => (v === null || v === undefined ? localStorage.removeItem(K + k) : localStorage.setItem(K + k, JSON.stringify(v)));
  const redirectUri = location.origin + location.pathname.replace(/index\.html$/, ""); // the registered address ends in /scheduler/

  /* ---------- Microsoft sign-in (OAuth 2 code + PKCE, no library) ---------- */
  const MS = `https://login.microsoftonline.com/${C.msTenant || "consumers"}/oauth2/v2.0`;
  const MS_SCOPE = "Files.ReadWrite offline_access";
  const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  async function msLogin() {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
    sessionStorage.setItem(K + "pkce", JSON.stringify({ verifier, state }));
    const q = new URLSearchParams({ client_id: C.msClientId, response_type: "code", redirect_uri: redirectUri, scope: MS_SCOPE, code_challenge: challenge, code_challenge_method: "S256", state, prompt: "select_account" });
    location.assign(`${MS}/authorize?${q}`);
    return new Promise(() => {}); // the page leaves
  }
  async function msToken(params) {
    const r = await fetch(`${MS}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: C.msClientId, scope: MS_SCOPE, ...params }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error_description || j.error || "Microsoft 로그인 오류");
    set("ms", { access: j.access_token, refresh: j.refresh_token, exp: Date.now() + (j.expires_in - 120) * 1000 });
  }
  // coming back from the Microsoft sign-in page: ?code=…&state=…
  const ready = (async () => {
    if (!on) return;
    const q = new URLSearchParams(location.search);
    if (!q.get("code") && !q.get("error")) return;
    const saved = JSON.parse(sessionStorage.getItem(K + "pkce") || "null");
    history.replaceState(null, "", redirectUri);
    if (q.get("error")) { sessionStorage.setItem(K + "err", q.get("error_description") || q.get("error")); return; }
    if (!saved || saved.state !== q.get("state")) return;
    sessionStorage.removeItem(K + "pkce");
    try { await msToken({ grant_type: "authorization_code", code: q.get("code"), redirect_uri: redirectUri, code_verifier: saved.verifier }); }
    catch (e) { sessionStorage.setItem(K + "err", e.message); }
  })();
  let msRefreshing = null;
  async function msAccess() {
    const t = get("ms");
    if (!t) throw new Error("먼저 Microsoft 계정으로 로그인해 주세요.");
    if (Date.now() < t.exp) return t.access;
    msRefreshing = msRefreshing || msToken({ grant_type: "refresh_token", refresh_token: t.refresh }).finally(() => { msRefreshing = null; });
    try { await msRefreshing; } catch (e) { set("ms", null); throw e; }
    return get("ms").access;
  }
  async function graph(path, opt = {}) {
    const r = await fetch("https://graph.microsoft.com/v1.0" + path, { ...opt, headers: { Authorization: "Bearer " + (await msAccess()), ...(opt.headers || {}) } });
    return r;
  }

  /* ---------- the data folder in OneDrive (the one the PC app uses) ---------- */
  const NAMES = ["projects", "todos", "logs", "journal", "settings", "expenses", "assets", "routines"];
  async function findFolder() {
    let f = get("folder");
    if (f) return f;
    // the PC app's folder: the newest folder that holds projects.json
    const r = await graph("/me/drive/root/search(q='projects.json')?$select=name,parentReference,lastModifiedDateTime&$top=50");
    const j = await r.json();
    const hits = (j.value || []).filter((x) => x.name === "projects.json" && x.parentReference && x.parentReference.id)
      .sort((a, b) => b.lastModifiedDateTime.localeCompare(a.lastModifiedDateTime));
    if (hits.length) f = { id: hits[0].parentReference.id, path: decodeURIComponent((hits[0].parentReference.path || "").replace(/^\/drive\/root:?/, "")) || "/" };
    else {
      // no PC data yet: start a "Scheduler" folder at the top of OneDrive
      const c = await graph("/me/drive/root/children", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Scheduler", folder: {}, "@microsoft.graph.conflictBehavior": "replace" }) });
      const cj = await c.json();
      f = { id: cj.id, path: "/Scheduler" };
    }
    set("folder", f);
    return f;
  }
  const cache = (n, v) => (v === undefined ? get("data." + n) : set("data." + n, v));
  const etags = get("etags") || {};
  const pending = new Set(get("pending") || []);
  const savePending = () => set("pending", [...pending]);
  const offline = (e) => e instanceof TypeError || !navigator.onLine; // fetch() network failure

  const store = {
    async load(name) {
      try {
        const f = await findFolder();
        const r = await graph(`/me/drive/items/${f.id}:/${name}.json?$select=eTag`);
        if (r.status === 404) return null;
        const meta = await r.json();
        const c = await graph(`/me/drive/items/${f.id}:/${name}.json:/content`);
        const data = await c.json();
        etags[name] = meta.eTag; set("etags", etags); cache(name, data);
        return data;
      } catch (e) {
        if (offline(e)) return cache(name) ?? null; // no connection: the last copy on this phone
        throw e;
      }
    },
    async stamps() {
      const f = await findFolder();
      const r = await graph(`/me/drive/items/${f.id}/children?$select=name,eTag&$top=200`);
      const j = await r.json();
      const out = {};
      NAMES.forEach((n) => { const x = (j.value || []).find((v) => v.name === n + ".json"); out[n] = x ? x.eTag : ""; });
      return out;
    },
    async save(name, data) {
      cache(name, data);
      try {
        const f = await findFolder();
        const h = { "Content-Type": "application/json" };
        if (etags[name]) h["If-Match"] = etags[name]; // someone else wrote it meanwhile → 412, merged and tried again
        const r = await graph(`/me/drive/items/${f.id}:/${name}.json:/content`, { method: "PUT", headers: h, body: JSON.stringify(data, null, 1) });
        if (r.status === 412) throw new Error("CONFLICT");
        if (!r.ok) throw new Error("OneDrive에 저장하지 못했어요 (" + r.status + ")");
        const j = await r.json();
        etags[name] = j.eTag; set("etags", etags);
        pending.delete(name); savePending();
        return j.eTag;
      } catch (e) {
        if (!offline(e)) throw e;
        pending.add(name); savePending(); // kept on the phone; sent (merged) when the connection is back
        return etags[name] || "";
      }
    },
    pending: () => [...pending],
    folder: () => get("folder"),
  };

  /* ---------- Google Calendar from the browser ---------- */
  const G_SCOPE = "https://www.googleapis.com/auth/calendar";
  let gTok = get("g"), gClient = null, gWait = null;
  const gsiLoaded = () => new Promise((res, rej) => {
    if (window.google && google.accounts && google.accounts.oauth2) return res();
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client"; s.onload = res; s.onerror = () => rej(new Error("구글 로그인 도구를 불러오지 못했어요."));
    document.head.appendChild(s);
  });
  async function gLogin(prompt) {
    await gsiLoaded();
    if (!gClient) gClient = google.accounts.oauth2.initTokenClient({ client_id: C.googleClientId, scope: G_SCOPE, callback: () => {} });
    return new Promise((res, rej) => {
      gClient.callback = (t) => {
        if (t.error) return rej(new Error(t.error_description || t.error));
        gTok = { access: t.access_token, exp: Date.now() + (t.expires_in - 120) * 1000 }; set("g", gTok); set("gOk", true); res(); setTimeout(() => gRememberHint(), 0);
      };
      gClient.error_callback = (e) => rej(new Error(e && e.type === "popup_closed" ? "로그인 창이 닫혔어요." : "구글 로그인이 막혔어요. 팝업을 허용해 주세요."));
      const hint = get("gHint");
      gClient.requestAccessToken(hint ? { prompt, hint } : { prompt });
    });
  }
  // remember which Google account this is (only in this browser), so a renewal never asks to pick one
  async function gRememberHint() {
    if (get("gHint") || !gValid()) return;
    try { const r = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary", { headers: { Authorization: "Bearer " + gTok.access } }); const j = await r.json(); if (j && j.id && j.id.includes("@")) set("gHint", j.id); } catch (e) {}
  }
  // renew quietly on the next tap before the hour runs out (pop-ups are only allowed right after a tap)
  let gRenewing = null, gFailAt = 0;
  function gRenewOnTap() {
    if (!get("gOk") || gRenewing || Date.now() - gFailAt < 3 * 60 * 1000) return;
    if (gTok && gTok.exp - Date.now() > 15 * 60 * 1000) return;
    gRenewing = gLogin("").then(() => { gRememberHint(); const b = document.querySelector(".g-renew"); if (b && b._done) b._done(); }, () => { gFailAt = Date.now(); }).finally(() => { gRenewing = null; });
  }
  document.addEventListener("pointerup", gRenewOnTap, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Enter") gRenewOnTap(); }, true);
  // the browser token lasts an hour; a new one needs a tap (pop-ups are only allowed right after one)
  const gValid = () => gTok && Date.now() < gTok.exp;
  function gNeedTap() {
    if (gWait) return gWait;
    gWait = new Promise((res, rej) => {
      const bar = document.createElement("button");
      bar.className = "g-renew"; bar.type = "button"; bar.textContent = "🔄 구글 캘린더 다시 연결 (눌러 주세요)";
      bar._done = () => { bar.remove(); gWait = null; res(); };
      bar.onclick = (ev) => { ev.stopPropagation(); if (gRenewing) return; gLogin("").then(() => { gRememberHint(); bar._done(); }, (e) => { bar.textContent = "🔄 다시 연결: " + e.message; }); };
      // while the loading card is up, the button sits inside it
      const busyBar = document.getElementById("busyBar"), box = busyBar && busyBar.querySelector(".busy-box");
      const place = () => { const inBusy = busyBar && busyBar.classList.contains("on"); const host = inBusy ? box : document.body; if (bar.parentNode !== host && bar.isConnected !== false) host.appendChild(bar); };
      document.body.appendChild(bar); place();
      if (busyBar) new MutationObserver(() => { if (bar.parentNode) place(); }).observe(busyBar, { attributes: true, attributeFilter: ["class"] });
    });
    return gWait;
  }
  async function gAccess() {
    if (gValid()) return gTok.access;
    await gNeedTap();
    return gTok.access;
  }
  async function gapi(path, opt = {}, retry = true) {
    const r = await fetch("https://www.googleapis.com/calendar/v3" + path, { ...opt, headers: { Authorization: "Bearer " + (await gAccess()), "Content-Type": "application/json", ...(opt.headers || {}) } });
    if (r.status === 401 && retry) { gTok = null; set("g", null); return gapi(path, opt, false); }
    if (r.status === 204) return null;
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error("구글 캘린더 오류: " + ((j.error && j.error.message) || r.status)); e.status = r.status; throw e; }
    return j;
  }
  const enc = encodeURIComponent;
  const PROJECT_KEY = "schedulerProject";
  const toUi = (cal, e) => {
    const s = e.start || {}, en = e.end || {}, o = e.originalStartTime || {};
    return {
      id: e.id, calendarId: cal, title: e.summary || "(제목 없음)", start: s.date || s.dateTime, end: en.date || en.dateTime, allDay: "date" in s,
      location: e.location || "", project: ((e.extendedProperties || {}).private || {})[PROJECT_KEY] || "", description: e.description || "",
      colorId: e.colorId || null, recurring: !!e.recurringEventId, recurringEventId: e.recurringEventId || null, originalStart: o.date || o.dateTime || null, htmlLink: e.htmlLink,
    };
  };
  const toGoogle = (d) => {
    const b = { summary: d.title || "(제목 없음)", description: d.description || "" };
    if ("location" in d) b.location = d.location || "";
    if ("project" in d) b.extendedProperties = { private: { [PROJECT_KEY]: (d.project || "").trim() } };
    const tz = d.timeZone || "Asia/Seoul";
    // an update merges start/end with what Google has: clear the other kind (종일 ⇄ 시간 일정 would be invalid)
    if (d.allDay) { b.start = { date: d.start.slice(0, 10), dateTime: null, timeZone: null }; b.end = { date: d.end.slice(0, 10), dateTime: null, timeZone: null }; }
    else { b.start = { dateTime: d.start, timeZone: tz, date: null }; b.end = { dateTime: d.end, timeZone: tz, date: null }; }
    b.colorId = d.colorId ? String(d.colorId) : null;
    if (d.recurrence) b.recurrence = [d.recurrence];
    return b;
  };
  // a new event has nothing to clear: no null date / dateTime in its start and end
  const noNulls = (b) => { for (const k of ["start", "end"]) if (b[k]) b[k] = Object.fromEntries(Object.entries(b[k]).filter(([, v]) => v != null)); return b; };
  async function listAll(cal, params) {
    const out = [];
    let page = null;
    do {
      const q = new URLSearchParams({ maxResults: "2500", ...params });
      if (page) q.set("pageToken", page);
      const j = await gapi(`/calendars/${enc(cal)}/events?${q}`);
      out.push(...(j.items || []));
      page = j.nextPageToken;
    } while (page);
    return out;
  }
  async function many(ids, params) {
    const res = await Promise.all(ids.map((c) => listAll(c, params).then((items) => [c, items], (e) => { if (e.status === 410) throw e; return [c, []]; })));
    return res;
  }
  // repeating events: the same rules as the PC app (gcal.py)
  const pz = (n) => String(n).padStart(2, "0");
  const utcStamp = (d) => `${d.getUTCFullYear()}${pz(d.getUTCMonth() + 1)}${pz(d.getUTCDate())}T${pz(d.getUTCHours())}${pz(d.getUTCMinutes())}${pz(d.getUTCSeconds())}Z`;
  const dayBefore = (s) => { const d = new Date(s.slice(0, 10) + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10).replace(/-/g, ""); };
  const untilRules = (lines, orig, allDay) => {
    const until = allDay ? dayBefore(orig) : utcStamp(new Date(new Date(orig).getTime() - 1000));
    return (lines || []).map((l) => (l.toUpperCase().startsWith("RRULE:") ? "RRULE:" + l.slice(6).split(";").filter((p) => p && !/^(UNTIL|COUNT)=/i.test(p)).concat("UNTIL=" + until).join(";") : l));
  };
  const series = (cal, id) => gapi(`/calendars/${enc(cal)}/events/${enc(id)}`);
  const isFirst = (m, orig) => ("date" in (m.start || {}) ? orig.slice(0, 10) <= m.start.date : new Date(orig) <= new Date(m.start.dateTime));
  const endBefore = (cal, m, orig) => gapi(`/calendars/${enc(cal)}/events/${enc(m.id)}`, { method: "PATCH", body: JSON.stringify({ recurrence: untilRules(m.recurrence, orig, "date" in (m.start || {})) }) });
  async function remainingRules(cal, m, orig) {
    const lines = m.recurrence || [];
    if (!lines.some((l) => /COUNT=/i.test(l))) return lines;
    const j = await gapi(`/calendars/${enc(cal)}/events/${enc(m.id)}/instances?${new URLSearchParams({ timeMax: orig.length === 10 ? orig + "T00:00:00Z" : orig, maxResults: "2500" })}`);
    const before = (j.items || []).length;
    return lines.map((l) => (l.toUpperCase().startsWith("RRULE:") ? "RRULE:" + l.slice(6).split(";").map((p) => (/^COUNT=/i.test(p) ? "COUNT=" + Math.max(1, parseInt(p.slice(6), 10) - before) : p)).join(";") : l));
  }
  const isoDate = (d) => d.toISOString().slice(0, 10);
  function shiftSeries(m, d, orig) {
    const ms = m.start || {}, tz = d.timeZone || "Asia/Seoul";
    if (d.allDay) {
      const day = (s) => new Date(s.slice(0, 10) + "T00:00:00Z");
      const d0 = "date" in ms ? day(ms.date) : day(ms.dateTime);
      const shift = "date" in ms ? day(d.start) - day(orig) : 0;
      const first = new Date(d0.getTime() + shift), len = day(d.end) - day(d.start);
      return { start: { date: isoDate(first), dateTime: null, timeZone: null }, end: { date: isoDate(new Date(first.getTime() + len)), dateTime: null, timeZone: null } };
    }
    const s = new Date(d.start), e = new Date(d.end);
    let first;
    if ("dateTime" in ms) first = new Date(new Date(ms.dateTime).getTime() + (s - new Date(orig)));
    else { first = new Date(ms.date + "T00:00:00"); first.setHours(s.getHours(), s.getMinutes(), 0, 0); }
    const iso = (x) => (typeof isoLocal === "function" ? isoLocal(x) : x.toISOString());
    return { start: { dateTime: iso(first), timeZone: tz, date: null }, end: { dateTime: iso(new Date(first.getTime() + (e - s))), timeZone: tz, date: null } };
  }
  async function updateOne(d) {
    const b = toGoogle(d); if (!d.recurrence || d.recurringEventId) delete b.recurrence; // a one-off event made repeating keeps its new rule
    const src = d.originalCalendarId || d.calendarId, dst = d.calendarId;
    let e = await gapi(`/calendars/${enc(src)}/events/${enc(d.id)}`, { method: "PATCH", body: JSON.stringify(b) });
    if (src !== dst) e = await gapi(`/calendars/${enc(src)}/events/${enc(d.id)}/move?destination=${enc(dst)}`, { method: "POST" });
    return toUi(dst, e);
  }
  const cal = {
    async list_calendars() {
      const items = [];
      let page = null;
      do { const j = await gapi(`/users/me/calendarList${page ? "?pageToken=" + enc(page) : ""}`); items.push(...(j.items || [])); page = j.nextPageToken; } while (page);
      return items.map((c) => ({ id: c.id, name: c.summaryOverride || c.summary || c.id, color: c.backgroundColor || "#4f8ef7", primary: !!c.primary, writable: ["owner", "writer"].includes(c.accessRole), selected: c.selected !== false, timeZone: c.timeZone }))
        .sort((a, b) => (b.primary - a.primary) || (b.writable - a.writable) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    },
    async list_events(ids, min, max) {
      const got = await many(ids, { timeMin: min, timeMax: max, singleEvents: "true", orderBy: "startTime" });
      return got.flatMap(([c, items]) => items.filter((e) => e.status !== "cancelled").map((e) => toUi(c, e)));
    },
    async list_changes(ids, min, max, updatedMin) {
      const got = await many(ids, { timeMin: min, timeMax: max, updatedMin, showDeleted: "true", singleEvents: "true" });
      const events = [], removed = [];
      got.forEach(([c, items]) => items.forEach((e) => (e.status === "cancelled" ? removed.push({ id: e.id, calendarId: c }) : events.push(toUi(c, e)))));
      return { events, removed };
    },
    async create_event(d) {
      const b = noNulls(toGoogle(d)); if (b.colorId === null) delete b.colorId;
      return toUi(d.calendarId, await gapi(`/calendars/${enc(d.calendarId)}/events`, { method: "POST", body: JSON.stringify(b) }));
    },
    update_event: updateOne,
    async delete_event(c, id) { await gapi(`/calendars/${enc(c)}/events/${enc(id)}`, { method: "DELETE" }); return true; },
    async delete_event_scope(c, id, scope, sid, orig) {
      if (scope === "one" || !sid) return cal.delete_event(c, id);
      const m = await series(c, sid);
      if (scope === "all" || isFirst(m, orig)) await gapi(`/calendars/${enc(c)}/events/${enc(sid)}`, { method: "DELETE" });
      else await endBefore(c, m, orig);
      return true;
    },
    async update_event_scope(d, scope) {
      const sid = d.recurringEventId, orig = d.originalStart;
      if (scope === "one" || !sid || !orig) return updateOne(d);
      const b = toGoogle(d); delete b.recurrence;
      const src = d.originalCalendarId || d.calendarId, dst = d.calendarId;
      const m = await series(src, sid);
      if (scope === "all" || isFirst(m, orig)) {
        Object.assign(b, shiftSeries(m, d, orig));
        let e = await gapi(`/calendars/${enc(src)}/events/${enc(sid)}`, { method: "PATCH", body: JSON.stringify(b) });
        if (src !== dst) e = await gapi(`/calendars/${enc(src)}/events/${enc(sid)}/move?destination=${enc(dst)}`, { method: "POST" });
        return toUi(dst, e);
      }
      const rules = await remainingRules(src, m, orig);
      await endBefore(src, m, orig);
      b.recurrence = rules; if (b.colorId === null) delete b.colorId;
      return toUi(dst, await gapi(`/calendars/${enc(dst)}/events`, { method: "POST", body: JSON.stringify(noNulls(b)) }));
    },
  };

  window.Cloud = {
    on, ready, store, cal,
    msSignedIn: () => !!get("ms"),
    gConnected: () => !!get("gOk"),
    msLogin, gLogin: () => gLogin(get("gOk") ? "" : "consent"),
    takeError: () => { const e = sessionStorage.getItem(K + "err"); sessionStorage.removeItem(K + "err"); return e; },
    logout: () => { ["ms", "g", "gOk", "folder", "etags", "pending"].forEach((k) => set(k, null)); NAMES.forEach((n) => set("data." + n, null)); },
  };
})();
