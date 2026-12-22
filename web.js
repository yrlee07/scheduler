// Backend for the mobile / web version (no Python).
// With config.js filled in (cloud.js): app data in the same OneDrive folder as the PC app + Google Calendar.
// Without it: app data stays in this device's browser storage and Google Calendar is not connected.
// Used when the page is opened from its web address, as an installed web app, or with ?web in the address.
(function () {
  // the desktop exe serves the page from 127.0.0.1 (or file:), the design preview from localhost
  const local = location.protocol.startsWith("http") && !["localhost", "127.0.0.1", ""].includes(location.hostname);
  const on = local || new URLSearchParams(location.search).has("web") || matchMedia("(display-mode: standalone)").matches;
  const ok = (data) => Promise.resolve({ ok: true, data: data === undefined ? null : JSON.parse(JSON.stringify(data)) });
  const fail = (msg) => Promise.resolve({ ok: false, error: msg });
  const wrap = (fn) => async (...a) => { try { return await ok(await fn(...a)); } catch (e) { return fail(e.message || String(e)); } };
  const KEY = "sched.web.";
  const NO_GOOGLE = "모바일 버전은 아직 구글 캘린더와 연결되지 않았어요.";
  const C = window.Cloud;
  const cloud = !!(C && C.on);
  const deviceApi = {
    status: () => ok({ hasClientSecret: true, loggedIn: true, email: "모바일 · 이 기기에 저장" }),
    login: () => ok({}),
    logout: () => ok({}),
    local_load: (name) => { try { return ok(JSON.parse(localStorage.getItem(KEY + name) || "null")); } catch { return ok(null); } },
    local_save: (name, data) => {
      try { localStorage.setItem(KEY + name, JSON.stringify(data)); return ok(true); }
      catch (e) { return fail("이 기기에 저장하지 못했어요 (저장 공간 부족)."); }
    },
    list_calendars: () => ok([]),
    list_events: () => ok([]),
    list_changes: () => ok({ events: [], removed: [] }),
    create_event: () => fail(NO_GOOGLE),
    update_event: () => fail(NO_GOOGLE),
    delete_event: () => fail(NO_GOOGLE),
  };
  const cloudApi = !cloud ? null : {
    status: wrap(async () => {
      await C.ready;
      const err = C.takeError();
      const ms = C.msSignedIn(), g = C.gConnected();
      const f = C.store.folder();
      return { hasClientSecret: true, loggedIn: ms && g, webStep: !ms ? "ms" : !g ? "google" : null, loginError: err, email: f ? "OneDrive " + f.path : "OneDrive" };
    }),
    login: wrap(async () => { if (!C.msSignedIn()) await C.msLogin(); else await C.gLogin(); return {}; }),
    logout: wrap(async () => { C.logout(); return {}; }),
    local_load: wrap((n) => C.store.load(n)),
    local_save: wrap((n, d) => C.store.save(n, d)),
    local_stamps: wrap(() => C.store.stamps()),
    data_folder: wrap(() => { const f = C.store.folder(); return f ? "OneDrive" + f.path : ""; }),
    ...Object.fromEntries(["list_calendars", "list_events", "list_changes", "create_event", "update_event", "delete_event", "delete_event_scope", "update_event_scope"].map((k) => [k, wrap((...a) => C.cal[k](...a))])),
  };
  window.WebApi = {
    active: () => on,
    cloud: () => cloud,
    open_data_folder: () => ok(""),
    ...(cloud ? cloudApi : deviceApi),
  };
  // back online (or back to the app): send what was saved on the phone while offline, merged with the latest
  if (cloud) {
    const resend = () => { if (navigator.onLine && window.Workspace && Workspace.resave) C.store.pending().forEach((n) => Workspace.resave(n)); };
    addEventListener("online", resend);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) { resend(); if (window.Workspace && Workspace.checkNow) Workspace.checkNow(); } });
  }
  // phone layout: the sidebar becomes a drawer opened with ☰
  addEventListener("DOMContentLoaded", () => {
    const btn = document.getElementById("menuBtn"), side = document.querySelector(".sidebar");
    if (!btn || !side) return;
    const shade = document.createElement("div");
    shade.className = "side-shade";
    document.body.appendChild(shade);
    const set = (v) => document.body.classList.toggle("side-open", v);
    // PC: ☰ hides / shows the whole left panel, and the choice is remembered
    const wide = () => !matchMedia("(max-width: 760px)").matches;
    const hide = (v) => {
      document.body.classList.toggle("side-hidden", v);
      btn.title = wide() ? (v ? "왼쪽 패널 펼치기" : "왼쪽 패널 숨기기") : "메뉴";
      try { localStorage.setItem("scheduler.sideHidden", v ? "1" : "0"); } catch {}
      setTimeout(() => dispatchEvent(new Event("resize")), 0);
    };
    let hidden = false;
    try { hidden = localStorage.getItem("scheduler.sideHidden") === "1"; } catch {}
    document.body.classList.toggle("side-hidden", hidden);
    btn.title = wide() ? (hidden ? "왼쪽 패널 펼치기" : "왼쪽 패널 숨기기") : "메뉴";
    btn.onclick = () => (wide() ? hide(!document.body.classList.contains("side-hidden")) : set(!document.body.classList.contains("side-open")));
    shade.onclick = () => set(false);
    // picking a project, a day, an agenda item or "새 일정" in the drawer closes it
    side.addEventListener("click", (e) => {
      if (!matchMedia("(max-width: 760px)").matches) return;
      if (e.target.closest(".proj-side li, .mini td, .mini .day, .mini button:not(.icon-btn), .agenda li, #newEventBtn, #flipClock")) setTimeout(() => set(false), 120);
    });
    document.getElementById("tabs").addEventListener("click", () => set(false));
  });
  if (on) {
    document.documentElement.classList.add("web-app", cloud ? "web-cloud" : "web-local");
    // keep the app data even when the phone is low on space
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
  }
})();
