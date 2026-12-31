import { h, render } from "https://esm.sh/preact@10.24.3";
import { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef } from "https://esm.sh/preact@10.24.3/hooks";
import htm from "https://esm.sh/htm@3.1.1";
import { createBackend } from "./backend.js?v=20261231c";
import { computeBadges } from "./badges.js?v=20261231c";
import { pickSign } from "./coach-signs.js?v=20261231c";

const html = htm.bind(h);
const CFG = window.CLASSCLAIM_CONFIG || {};
const TZ = CFG.timeZone || "America/Indiana/Indianapolis";
const FORMATS = CFG.formats || {};
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SHORT_DAYS = DAYS.map((d) => d.slice(0, 3));

// ---------------------------------------------------------------------------
// Time helpers (everything is shown in the center's time zone)

const fmt = (opts) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, ...opts });
const fTime = fmt({ hour: "numeric", minute: "2-digit" });
const fDay = fmt({ weekday: "short", month: "short", day: "numeric" });
const fDayTime = fmt({ weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const fWeekdayTime = fmt({ weekday: "short", hour: "numeric", minute: "2-digit" });
const fYmd = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

const time = (iso) => fTime.format(new Date(iso));
function timeRange(a, b) {
  const s = time(a), e = time(b);
  const sp = s.split(" "), ep = e.split(" ");
  return sp[1] === ep[1] ? `${sp[0]} – ${e}` : `${s} – ${e}`;
}
const todayYmd = () => fYmd.format(new Date());
function addDays(ymd, n) {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const weekdayOf = (ymd) => new Date(ymd + "T12:00:00Z").getUTCDay();
const weekStart = (ymd) => addDays(ymd, -weekdayOf(ymd));
const ymdLabel = (ymd, opts) => new Date(ymd + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", ...opts });
const hhmmLabel = (hhmm) => {
  const [hh, mm] = hhmm.split(":").map(Number);
  return `${((hh + 11) % 12) + 1}:${String(mm).padStart(2, "0")} ${hh < 12 ? "AM" : "PM"}`;
};

function opensLabel(iso, now) {
  const ms = new Date(iso) - now;
  if (ms <= 0) return "Open now";
  if (ms < 3600e3) return `Opens in ${Math.ceil(ms / 60e3)} min`;
  if (ms < 24 * 3600e3) return `Opens in ${Math.floor(ms / 3600e3)}h ${Math.round((ms % 3600e3) / 60e3)}m`;
  return `Opens ${fWeekdayTime.format(new Date(iso))}`;
}
function ago(iso) {
  if (!iso) return "never";
  const m = Math.round((Date.now() - new Date(iso)) / 60e3);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
}

const ruleKey = (name, weekday, t) => `${name.trim().toLowerCase()}|${weekday}|${t}`;
const fmtInfo = (f) => FORMATS[f] || { label: "Other", color: "#8b8d98" };

// How a past or finished request reads in lists: which label, and the line under it.
function reqLabel(r, cls, now) {
  // The class itself was taken off the schedule; the member didn't give up their spot.
  if (cls?.removed_at && ["booked", "waitlisted", "cancelled"].includes(r.status) && !byMember(r)) return "class_removed";
  if (cls && new Date(cls.starts_at) <= now && ["booked", "waitlisted"].includes(r.status)) return "past_" + r.status;
  return r.status === "cancelled" && byMember(r) && /_waitlist$/.test(r.cancelled_via || "") ? "left_waitlist" : r.status;
}
// The server keeps this exact message (the admin counts look for it), so it's reworded here.
const byMember = (r) => r.status === "cancelled" && r.message === "Cancelled from ClassClaim.";
const reqNote = (r, label) => label === "class_removed" ? "This class was removed from the schedule."
  : byMember(r) ? (label === "left_waitlist" ? "You left the waitlist." : "You gave up your spot.") : r.message || "";

// What a class looks like to this member right now.
function classState(c, req, now) {
  if (c.removed_at) return "removed";
  if (new Date(c.starts_at) <= now) return req && ["booked", "waitlisted"].includes(req.status) ? `past_${req.status}` : "past";
  if (req && ["booked", "waitlisted", "in_progress", "scheduled"].includes(req.status)) return req.status;
  if (new Date(c.opens_at) > now) return "not_open";
  return c.booked >= c.capacity ? "full" : "open";
}

const STATUS = {
  booked: { label: "Booked", tone: "good", icon: "check" },
  past_booked: { label: "Attended", tone: "muted", icon: "check" },
  waitlisted: { label: "Waitlisted", tone: "warn", icon: "hourglass" },
  past_waitlisted: { label: "Was waitlisted", tone: "muted", icon: "hourglass" },
  scheduled: { label: "AutoBook", tone: "info", icon: "bolt" },
  in_progress: { label: "Booking…", tone: "info", icon: "bolt" },
  failed: { label: "Failed", tone: "bad", icon: "x" },
  // "Cancelled" is only ever said of a class itself; a member giving up their spot is "unbooked".
  cancelled: { label: "Unbooked", tone: "muted", icon: "x" },
  left_waitlist: { label: "Left waitlist", tone: "muted", icon: "x" },
  skipped: { label: "Skipped", tone: "muted", icon: "skip" },
  class_removed: { label: "Class removed", tone: "bad", icon: "x" },
  removed: { label: "Removed", tone: "bad", icon: "x" },
  reminder: { label: "Reminder", tone: "info", icon: "bell" },
};

// ---------------------------------------------------------------------------
// Small UI pieces

const ICONS = {
  check: "M5 12.5l4.5 4.5L19 7.5",
  x: "M6 6l12 12M18 6L6 18",
  bolt: "M13 2L4.5 13.5H11L10 22l8.5-11.5H12L13 2z",
  hourglass: "M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9s8 4 8 9",
  skip: "M6 6l8 6-8 6V6zM17 6v12",
  chevL: "M15 18l-6-6 6-6",
  chevR: "M9 6l6 6-6 6",
  checkCircle: "M12 21a9 9 0 100-18 9 9 0 000 18zM8 12.4l2.8 2.8L16 9.8",
  swap: "M7 20V4M3.5 7.5L7 4l3.5 3.5M17 4v16M13.5 16.5L17 20l3.5-3.5",
  repeat: "M17 2l4 4-4 4M3 11V9a3 3 0 013-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 01-3 3H3",
  calendar: "M7 3v3M17 3v3M4 9h16M6 5h12a2 2 0 012 2v12a2 2 0 01-2 2H6a2 2 0 01-2-2V7a2 2 0 012-2z",
  clock: "M12 7v5l3 2M12 21a9 9 0 100-18 9 9 0 000 18z",
  user: "M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0",
  search: "M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4",
  pin: "M12 21s-6-5.5-6-11a6 6 0 0112 0c0 5.5-6 11-6 11zM12 12a2 2 0 100-4 2 2 0 000 4z",
  refresh: "M20 11a8 8 0 10-2.3 5.7M20 4v7h-7",
  copy: "M9 9h10v10H9zM5 15V5h10",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  bell: "M6 16V11a6 6 0 0112 0v5l2 2H4l2-2zM10 20a2 2 0 004 0",
  mail: "M3.5 6h17v12h-17zM4 6.5l8 6 8-6",
  alert: "M12 9v4M12 17h.01M10.3 3.9L2 18a2 2 0 001.7 3h16.6a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z",
  close: "M6 6l12 12M18 6L6 18",
  type: "M4 7V4h16v3M9 20h6M12 4v16",
  sun: "M12 17a5 5 0 100-10 5 5 0 000 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4",
  moon: "M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z",
  download: "M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14",
  share: "M12 15V3M8 7l4-4 4 4M7 11H5v10h14V11h-2",
  plus: "M12 5v14M5 12h14",
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  dots: "M12 5.5h.01M12 12h.01M12 18.5h.01",
  info: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 11v5M12 7.5h.01",
  pause: "M9 5v14M15 5v14",
  chart: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  sparkle: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z",
  tool: "M14.7 6.3a4 4 0 00-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 005.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z",
  userPlus: "M10 12a4 4 0 100-8 4 4 0 000 8zM2 21a8 8 0 0116 0M19 8v6M16 11h6",
  chat: "M4 5h16v11H9l-5 4V5zM8 9.5h8M8 12.5h5",
  heart: "M12 20.5s-7.5-4.6-9.3-9.4C1.4 7.6 3.6 4 7.2 4c2 0 3.6 1.1 4.8 2.8C13.2 5.1 14.8 4 16.8 4c3.6 0 5.8 3.6 4.5 7.1-1.8 4.8-9.3 9.4-9.3 9.4z",
};

// ---------------------------------------------------------------------------
// Install as an app. Chrome/Edge hand us an install prompt (caught early in index.html);
// iPhones and other browsers get short instructions instead.

const installState = { evt: window.__installEvt || null, subs: new Set() };
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installState.evt = e; installState.subs.forEach((f) => f()); });
addEventListener("appinstalled", () => { installState.evt = null; installState.subs.forEach((f) => f()); });
const isInstalled = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isAndroid = () => /android/i.test(navigator.userAgent);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).catch(() => {});

function useInstall() {
  const [, bump] = useState(0);
  useEffect(() => { const f = () => bump((n) => n + 1); installState.subs.add(f); return () => installState.subs.delete(f); }, []);
  return {
    hidden: isInstalled(),
    async install(showHelp) {
      const e = installState.evt;
      if (!e) return showHelp();
      installState.evt = null;
      e.prompt();
      await e.userChoice.catch(() => null);
    },
  };
}

// Push notifications. Phones need the app on the home screen first on iPhone; Android and
// desktop browsers can turn them on straight away.
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const deviceName = () => {
  const ua = navigator.userAgent;
  return isIOS() ? (/ipad/i.test(ua) || !/iphone/i.test(ua) ? "iPad" : "iPhone") : isAndroid() ? "Android"
    : /mac/i.test(ua) ? "Mac" : /windows/i.test(ua) ? "Windows" : "Browser";
};
const keyBytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

function usePush(backend) {
  const demo = backend.mode === "demo";
  // checking | on | off | denied | needs-install | unsupported
  const [state, setState] = useState("checking");
  useEffect(() => {
    if (demo) return setState(localStorage.getItem("classclaim-demo-push") ? "on" : "off");
    if (isIOS() && !isInstalled()) return setState("needs-install");
    if (!pushSupported()) return setState("unsupported");
    navigator.serviceWorker.ready.then((reg) => reg.pushManager.getSubscription()).then((sub) => {
      if (sub && Notification.permission === "granted") {
        setState("on");
        backend.pushSubscribe(sub.toJSON(), deviceName(), true).catch(() => {}); // keep the server's copy current
      } else setState(Notification.permission === "denied" ? "denied" : "off");
    }).catch(() => setState("unsupported"));
  }, []);
  return {
    state,
    async enable() {
      if (demo) { localStorage.setItem("classclaim-demo-push", "1"); setState("on"); return; }
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        setState(perm === "denied" ? "denied" : "off");
        throw new Error(perm === "denied" ? "Notifications are blocked for ClassClaim. Allow them in your phone or browser settings, then try again." : "Notifications weren't turned on.");
      }
      const reg = await navigator.serviceWorker.ready;
      const { key } = await backend.pushKey();
      let sub = await reg.pushManager.getSubscription();
      if (sub && sub.options?.applicationServerKey && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== key) {
        await sub.unsubscribe(); sub = null; // made for an older key
      }
      sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
      await backend.pushSubscribe(sub.toJSON(), deviceName());
      setState("on");
    },
    async disable() {
      if (demo) { localStorage.removeItem("classclaim-demo-push"); setState("off"); return; }
      const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (sub) { await backend.pushUnsubscribe(sub.endpoint).catch(() => {}); await sub.unsubscribe(); }
      setState("off");
    },
  };
}

function InstallDialog({ onClose }) {
  useModal(onClose);
  const step = (icon, text) => html`<li><span class="step-icon"><${Icon} name=${icon} size=${16} /></span><span>${text}</span></li>`;
  const ios = isIOS(), android = isAndroid();
  return html`
    <div class="scrim" onClick=${onClose}></div>
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="install-title">
      <button class="icon-btn dialog-close" onClick=${onClose} aria-label="Close"><${Icon} name="close" /></button>
      <div class="auth-icon">${logo}</div>
      <h2 id="install-title">Install ClassClaim</h2>
      <p>Put ClassClaim on your home screen. It opens full screen like a regular app.</p>
      <ol class="install-steps">
        ${ios ? html`
          ${step("share", html`Tap the <b>Share</b> button (the square with an arrow) in Safari's toolbar.`)}
          ${step("plus", html`Scroll down and tap <b>Add to Home Screen</b>.`)}
          ${step("check", html`Tap <b>Add</b>.`)}`
        : android ? html`
          ${step("dots", html`Tap the <b>⋮</b> menu in the top corner of Chrome.`)}
          ${step("download", html`Tap <b>Add to Home screen</b> (or <b>Install app</b>).`)}
          ${step("check", html`Tap <b>Install</b>.`)}`
        : html`
          ${step("download", html`In Chrome or Edge, click the <b>install</b> icon at the right end of the address bar.`)}
          ${step("dots", html`Or open the browser's <b>⋮</b> menu and choose <b>Install ClassClaim</b> (in Chrome: <b>Cast, save and share</b> → <b>Install page as app</b>).`)}`}
      </ol>
      ${ios && html`<p class="fine">On iPhone, use Safari for this step. The first time you open the app, sign in once more with your email: type the code from the email into the app (the link would open Safari instead).</p>`}
      <button class="btn btn-primary btn-block" onClick=${onClose}>Got it</button>
    </div>`;
}

// Nudge to turn on notifications: first once the account is a few days old, then again a
// while later if the member said "Not now". Kept per device, since notifications are per device.
const NOTIFY_FIRST_DAYS = 3;
const NOTIFY_AGAIN_DAYS = 14;
const NOTIFY_KEY = "classclaim-notify-prompt";
const NOTIFY_GAP_DAYS = 7;    // at least this long between any two asks
const NOTIFY_LINE_DAYS = 30;  // how long the line on My classes stays away once closed
const notifyMemo = () => { try { return JSON.parse(localStorage.getItem(NOTIFY_KEY)) || {}; } catch { return {}; } };
const notifySave = (extra) => { try { localStorage.setItem(NOTIFY_KEY, JSON.stringify({ ...notifyMemo(), ...extra })); } catch { /* private mode */ } };
const daysSince = (t, now) => (t ? (now - t) / 86400e3 : Infinity);
// Could this device turn notifications on, and is the member open to being asked?
const canAskNotify = (push, demo) => ["off", "needs-install"].includes(push.state) && !notifyMemo().never
  && !(demo && !new URLSearchParams(location.search).has("prompt")); // demo visitors aren't nagged
// Right after joining a waitlist or setting up AutoBook or a reminder, when it would clearly help.
const shouldHintNotify = (push, demo, now) => canAskNotify(push, demo) && daysSince(notifyMemo().last, now) >= NOTIFY_GAP_DAYS;
// The quiet line on My classes. It gives way to the pop-up, and stays away for a while once closed.
const showNotifyLine = (push, profile, demo, now) => shouldHintNotify(push, demo, now)
  && !shouldPromptNotify(push, profile, demo, now) && daysSince(notifyMemo().line, now) >= NOTIFY_LINE_DAYS
  && daysSince(profile?.created_at && new Date(profile.created_at), now) >= NOTIFY_FIRST_DAYS;

const NOTIFY_HINTS = {
  waitlisted: "Want your phone to tell you if a spot opens up?",
  scheduled: "Want your phone to tell you the moment it's booked?",
  reminder: "Want this reminder on your phone? Otherwise it comes by email.",
};
function NotifyHint({ kind, push, busy, again, onTurnOn, onClose }) {
  return html`<div class="notify-hint" role="status">
    <span class="notify-hint-text"><${Icon} name="bell" size=${17} />${NOTIFY_HINTS[kind]}</span>
    <span class="notify-hint-actions">
      <button class="btn btn-soft btn-sm" disabled=${busy} onClick=${onTurnOn}>${push.state === "needs-install" ? "Show me how" : "Turn on"}</button>
      <button class="btn btn-ghost btn-sm" onClick=${() => onClose()}>Not now</button>
      ${again && html`<button class="notify-never" onClick=${() => onClose(true)}>Don't ask again</button>`}
    </span>
  </div>`;
}

function NotifyLine({ push, busy, onTurnOn, onClose }) {
  return html`<div class="notify-line">
    <${Icon} name="bell" size=${15} /><span>Notifications are off</span>
    <button class="notify-on" disabled=${busy} onClick=${onTurnOn}>${push.state === "needs-install" ? "Show me how" : "Turn on"}</button>
    <button class="icon-btn" onClick=${onClose} aria-label="Hide this for now"><${Icon} name="close" size=${14} /></button>
  </div>`;
}

function shouldPromptNotify(push, profile, demo, now) {
  if (!canAskNotify(push, demo)) return false;
  const m = notifyMemo();
  const age = profile?.created_at ? (now - new Date(profile.created_at)) / 86400e3 : Infinity;
  if (age < NOTIFY_FIRST_DAYS) return false;
  return !m.last || (now - m.last) / 86400e3 >= NOTIFY_AGAIN_DAYS;
}

function NotifyPrompt({ push, run, busy, onInstallHelp, onClose }) {
  const asked = notifyMemo().asked || 0;
  const done = (extra = {}) => {
    notifySave({ asked: asked + 1, last: Date.now(), ...extra });
    onClose();
  };
  const install = push.state === "needs-install";
  const item = (icon, text) => html`<li><span class="step-icon"><${Icon} name=${icon} size=${16} /></span><span>${text}</span></li>`;
  return html`
    <div class="scrim" onClick=${() => done()}></div>
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="notify-title">
      <button class="icon-btn dialog-close" onClick=${() => done()} aria-label="Close"><${Icon} name="close" /></button>
      <div class="auth-icon good"><${Icon} name="bell" size=${24} /></div>
      <h2 id="notify-title">${asked ? "Still want to turn on notifications?" : "Turn on notifications?"}</h2>
      <p>Get the most out of ClassClaim. Your phone lets you know:</p>
      <ul class="install-steps">
        ${item("check", "When a class is booked, you're on the waitlist, or you get off it")}
        ${item("bell", "The moment booking opens for a class you asked to be reminded about")}
        ${item("clock", html`30 minutes before class, with a one-tap <b>Can't make it</b>`)}
        ${item("alert", "If a class you're in is moved, cancelled or renamed")}
      </ul>
      ${install && html`<p class="fine">On iPhone, add ClassClaim to your Home Screen first, then turn on notifications from the app.</p>`}
      <button class="btn btn-primary btn-block" disabled=${busy} onClick=${() => {
        if (install) { done(); onInstallHelp(); return; }
        done();
        run(() => push.enable(), "Notifications are on for this device.");
      }}>${install ? "Show me how" : "Turn on notifications"}</button>
      <button class="btn btn-ghost btn-block" onClick=${() => done()}>Not now</button>
      ${asked > 0 && html`<button class="btn btn-ghost btn-block btn-sm" onClick=${() => done({ never: true })}>Don't ask again</button>`}
      <p class="fine center">You can turn notifications on or off any time in the account menu.</p>
    </div>`;
}

// Does joining need an admin's approval? An admin switch; read once for the welcome screen and guides.
let approvalP = null;
const approvalRequired = () => approvalP ??= (CFG.supabaseUrl && CFG.supabaseAnonKey
  ? fetch(`${CFG.supabaseUrl}/rest/v1/rpc/approval_required`, { method: "POST", headers: { apikey: CFG.supabaseAnonKey, "content-type": "application/json" }, body: "{}" })
    .then((r) => (r.ok ? r.json() : true)).then((v) => v !== false).catch(() => true)
  : Promise.resolve(true));
function useApproval(known) {
  const [v, setV] = useState(known ?? null);
  useEffect(() => { if (known == null) approvalRequired().then(setV); else setV(known); }, [known]);
  return v ?? false;
}

const DISCLAIMER = "ClassClaim isn't affiliated with the Monon Community Center. It works with their booking site as it is today, so it could stop working if they make changes. Always check the official schedule for anything important.";

// Optional support, only ever opened from the account menu.
function SupportDialog({ onClose }) {
  useModal(onClose);
  const user = CFG.venmoUser;
  const venmo = `https://venmo.com/?txn=pay&recipients=${encodeURIComponent(user)}&note=${encodeURIComponent("ClassClaim")}`;
  return html`
    <div class="scrim" onClick=${onClose}></div>
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="support-title">
      <button class="icon-btn dialog-close" onClick=${onClose} aria-label="Close"><${Icon} name="close" /></button>
      <div class="auth-icon heart"><${Icon} name="heart" size=${24} /></div>
      <h2 id="support-title">Support ClassClaim</h2>
      <p>ClassClaim is free to use, and it always will be. If it's saved you a spot or two and you'd like to help with hosting and upkeep, contributions are welcome but never expected.</p>
      <p>Thank you!</p>
      <a class="btn btn-venmo btn-block" href=${venmo} target="_blank" rel="noopener">Send with Venmo</a>
      <p class="fine center">Opens Venmo to @${user}.</p>
    </div>`;
}

// Ben's other apps and sites (account menu). A bottom sheet on phones, like the class panel. The list is in config.js.
function MoreAppsPanel({ onClose }) {
  const sheet = useRef(null);
  useModal(onClose);
  useSwipeToClose(sheet, onClose);
  const inside = (a) => html`
    <img class="app-icon" src=${a.icon} alt="" width="52" height="52" />
    <span><b>${a.name}${a.soon ? html` <i class="pill pill-muted">Coming soon</i>` : a.inviteOnly && html` <i class="pill pill-info">Invite only</i>`}</b><span>${a.text}</span></span>`;
  return html`
    <div class="scrim" onClick=${onClose}></div>
    <aside class="panel more-apps" ref=${sheet} role="dialog" aria-modal="true" aria-labelledby="apps-title">
      <div class="sheet-handle" aria-hidden="true"></div>
      <button class="icon-btn panel-close" onClick=${onClose} aria-label="Close"><${Icon} name="close" size=${20} /></button>
      <h2 id="apps-title">More from Ben</h2>
      <p>ClassClaim is one of a few apps and websites I've made. Here are some others.</p>
      <div class="about-choices">
        ${CFG.otherApps.map((a) => a.soon
          ? html`<div class="about-choice is-soon" key=${a.name}>${inside(a)}</div>`
          : html`<a class="about-choice" key=${a.name} href=${a.url} target="_blank" rel="noopener">${inside(a)}<${Icon} name="chevR" size=${18} /></a>`)}
      </div>
    </aside>`;
}

// Feedback (account menu, signed in) or a question (welcome screen, anyone). Goes to the admins by email.
function FeedbackDialog({ backend, kind = "feedback", signedIn, onClose }) {
  useModal(onClose);
  const q = kind === "question";
  const [f, setF] = useState({ message: "", email: "", name: "", website: "" });
  const [state, setState] = useState({});
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const send = async (e) => {
    e.preventDefault();
    setState({ busy: true });
    try {
      const r = await backend.sendFeedback({ kind, message: f.message.trim(), email: signedIn ? undefined : f.email.trim(), name: signedIn ? undefined : f.name.trim(), website: f.website, page: location.hash || "#/" });
      setState({ done: true, demo: r?.demo });
    } catch (err) { setState({ error: err.message }); }
  };
  return html`
    <div class="scrim" onClick=${onClose}></div>
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="feedback-title">
      <button class="icon-btn dialog-close" onClick=${onClose} aria-label="Close"><${Icon} name="close" /></button>
      ${state.done ? html`
        <div class="auth-icon good"><${Icon} name="check" size=${26} /></div>
        <h2 id="feedback-title">${q ? "Question sent" : "Thanks for the feedback!"}</h2>
        <p>${state.demo ? "This is the demo, so nothing was actually sent." : q ? "We'll reply by email, usually within a day or two." : "It goes straight to the person who runs ClassClaim. If it needs a reply, you'll hear back by email."}</p>
        <button class="btn btn-primary btn-block" onClick=${onClose}>Done</button>`
      : html`
        <h2 id="feedback-title">${q ? "Ask a question" : "Send feedback"}</h2>
        <p>${q ? "Wondering how ClassClaim works, or whether it's right for you? Ask away and we'll reply by email."
          : "Ideas, something confusing, a class that didn't book the way you expected: it all helps make ClassClaim better."}</p>
        <form class="form" onSubmit=${send}>
          ${!signedIn && html`
            <label>Your email
              <input type="email" required autocomplete="email" placeholder="you@example.com" value=${f.email} onInput=${set("email")} /></label>
            <label><span>Your name <span class="optional">(optional)</span></span>
              <input type="text" autocomplete="name" value=${f.name} onInput=${set("name")} /></label>`}
          <label>${q ? "Your question" : "Your feedback"}
            <textarea required rows="5" maxlength="4000" value=${f.message} onInput=${set("message")}
              placeholder=${q ? "What would you like to know?" : "What's working, what isn't, what you'd like to see…"}></textarea></label>
          <input class="hp" type="text" tabindex="-1" autocomplete="off" aria-hidden="true" value=${f.website} onInput=${set("website")} name="website" />
          ${state.error && html`<div class="form-error">${state.error}</div>`}
          <button class="btn btn-primary btn-block" disabled=${state.busy || f.message.trim().length < 2}>${state.busy ? "Sending…" : q ? "Send question" : "Send feedback"}</button>
        </form>
        <p class="fine center">${signedIn ? "Replies come to your ClassClaim email." : "We only use your email to reply."} You can also email <a href="mailto:${q ? "hello" : "feedback"}@classclaim.cc">${q ? "hello" : "feedback"}@classclaim.cc</a>.</p>`}
    </div>`;
}

// Members who sign in to the Monon schedule with a username (not their email) set it here.
function MononLoginDialog({ profile, backend, toast, onDone, onClose }) {
  useModal(onClose);
  const [value, setValue] = useState(profile.supersaas_login || "");
  const [state, setState] = useState({});
  const save = async (e, clear = false) => {
    e?.preventDefault();
    setState({ busy: true });
    try {
      await backend.setMononLogin(clear ? "" : value.trim());
      toast(clear || !value.trim() ? "ClassClaim will sign in to the Monon schedule with your email." : "Username saved and your Monon account is connected.", "good");
      onDone();
    } catch (err) { setState({ error: err.message }); }
  };
  return html`
    <div class="scrim" onClick=${onClose}></div>
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="login-title">
      <button class="icon-btn dialog-close" onClick=${onClose} aria-label="Close"><${Icon} name="close" /></button>
      <h2 id="login-title">Monon schedule login</h2>
      <p>Most people sign in to the Monon schedule with their email. If you use a <b>username</b> there instead, enter it here so ClassClaim can book for you.</p>
      <form class="form" onSubmit=${save}>
        <label>Monon schedule username
          <input type="text" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="username"
            placeholder="Your Monon username" value=${value} onInput=${(e) => setValue(e.target.value)} /></label>
        <p class="fine">Leave it empty to use your email (<b>${profile.email}</b>).</p>
        ${state.error && html`<div class="form-error">${state.error}</div>`}
        <button class="btn btn-primary btn-block" disabled=${state.busy}>${state.busy ? "Checking…" : "Save"}</button>
      </form>
      ${profile.supersaas_login && html`<button class="linkish" disabled=${state.busy} onClick=${(e) => save(e, true)}>Use my email instead</button>`}
    </div>`;
}

// Light/dark: follows the device until the member picks one; the choice is kept on this device.
const THEME_KEY = "classclaim-theme";
const currentTheme = () => document.documentElement.dataset.theme ||
  (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
function ThemeToggle() {
  const [theme, setTheme] = useState(currentTheme());
  const flip = () => {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem(THEME_KEY, next);
    setTheme(next);
  };
  return html`<button class="icon-btn theme-btn" onClick=${flip} aria-label=${theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
    title=${theme === "dark" ? "Light mode" : "Dark mode"}><${Icon} name=${theme === "dark" ? "sun" : "moon"} size=${18} /></button>`;
}
// Large text: a per-device choice, set on <html> before the app loads (index.html) so pages never jump.
const TEXT_KEY = "classclaim-text";
function LargeTextItem() {
  const [on, setOn] = useState(document.documentElement.classList.contains("large-text"));
  const flip = (e) => {
    const next = e.target.checked;
    document.documentElement.classList.toggle("large-text", next);
    try { next ? localStorage.setItem(TEXT_KEY, "large") : localStorage.removeItem(TEXT_KEY); } catch {}
    setOn(next);
  };
  return html`<label class="menu-item"><${Icon} name="type" />Large text
    <span class="switch sm"><input type="checkbox" checked=${on} onChange=${flip} /><span></span></span></label>`;
}
const Icon = ({ name, size = 16 }) => html`
  <svg class="icon" width=${size} height=${size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
       stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d=${ICONS[name]} />
  </svg>`;

const Pill = ({ status, children }) => {
  const s = STATUS[status];
  if (!s) return null;
  return html`<span class="pill pill-${s.tone}"><${Icon} name=${s.icon} size=${12} />${children || s.label}</span>`;
};

function Capacity({ c }) {
  const full = c.booked >= c.capacity;
  const pct = Math.min(100, Math.round((c.booked / Math.max(1, c.capacity)) * 100));
  return html`
    <div class="cap">
      <div class="cap-bar"><span style=${{ width: pct + "%" }} class=${full ? "full" : ""}></span></div>
      <span class="cap-text">${full ? (c.waitlist ? `Full · ${c.waitlist} waiting` : "Full") : `${c.capacity - c.booked} spots left`}</span>
    </div>`;
}

// Shown while something that can take a few seconds is under way (booking, waitlists, AutoBook…).
// It covers the page at once so nothing gets tapped twice, but only becomes visible after a moment,
// so quick actions don't flash. If it runs long, a second line says it's still going.
function Working({ label }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!label) return;
    const t = setTimeout(() => setSlow(true), 6000);
    return () => clearTimeout(t);
  }, [label]);
  return html`<div role="status" aria-live="polite">${label && html`<div class="working"><div class="working-card">
    <div class="spinner" aria-hidden="true"></div>
    <div><b>${label}</b><span>${slow ? "Still working on it. Hang tight." : "This can take a few seconds."}</span></div>
  </div></div>`}</div>`;
}

function Toasts({ toasts }) {
  return html`<div class="toasts" role="status" aria-live="polite">
    ${toasts.map((t) => html`<div key=${t.id} class="toast toast-${t.tone}">${t.text}</div>`)}
  </div>`;
}

// ---------------------------------------------------------------------------
// Schedule

function ClassCard({ c, req, rule, remind, now, onOpen }) {
  const state = classState(c, req, now);
  const f = fmtInfo(c.format);
  const past = state.startsWith("past");
  return html`
    <button class="card ${past ? "is-past" : ""} ${state === "removed" ? "is-removed" : ""} ${["booked", "waitlisted", "scheduled", "in_progress"].includes(state) ? "is-mine" : ""}"
            style=${{ "--fc": f.color }} onClick=${() => onOpen(c.slot_id)}>
      <div class="card-top">
        <span class="card-time">${timeRange(c.starts_at, c.ends_at)}</span>
        <span class="card-when"><b>${time(c.starts_at)}</b><span>${Math.round((new Date(c.ends_at) - new Date(c.starts_at)) / 60e3)} min</span></span>
        ${rule && html`<span class="card-repeat" title="On AutoBook every week"><${Icon} name="repeat" size=${12} /></span>`}
        ${!rule && remind && state === "not_open" && html`<span class="card-repeat" title="Reminder set for when booking opens"><${Icon} name="bell" size=${12} /></span>`}
      </div>
      <div class="card-body">
        <div class="card-name">${c.name}</div>
        <div class="card-meta">${[c.instructor, c.room].filter(Boolean).join(" · ")}</div>
        <div class="card-bottom">
          ${!past && state !== "removed" && html`<${Capacity} c=${c} />`}
          <div class="card-foot">
            ${STATUS[state] ? html`<${Pill} status=${state} />` : state === "not_open" ? html`<span class="hint"><${Icon} name="clock" size=${12} />${opensLabel(c.opens_at, now)}</span>` : null}
          </div>
        </div>
      </div>
    </button>`;
}

function ScheduleView({ data, now, onOpen, filters, setFilters }) {
  const today = todayYmd();
  const [week, setWeek] = useState(weekStart(today));
  const [day, setDay] = useState(today);
  const days = Array.from({ length: 7 }, (_, i) => addDays(week, i));
  const lastDate = data.classes.length ? data.classes[data.classes.length - 1].local_date : today;
  const firstDate = data.classes.length ? data.classes[0].local_date : today;

  const shown = useMemo(() => {
    const term = filters.q.trim().toLowerCase();
    return data.classes.filter((c) => {
      if (c.local_date < week || c.local_date > addDays(week, 6)) return false;
      if (filters.formats.size && !filters.formats.has(String(c.format))) return false;
      if (term && !`${c.name} ${c.instructor || ""} ${c.room || ""}`.toLowerCase().includes(term)) return false;
      if (filters.mine) {
        const r = data.reqBySlot.get(c.slot_id);
        if (!r || !["booked", "waitlisted", "scheduled", "in_progress"].includes(r.status)) return false;
      }
      return true;
    });
  }, [data, week, filters]);

  const byDay = useMemo(() => {
    const m = new Map(days.map((d) => [d, []]));
    for (const c of shown) m.get(c.local_date)?.push(c);
    return m;
  }, [shown, week]);

  const go = (n) => {
    const w = addDays(week, 7 * n);
    setWeek(w);
    setDay(w <= today && today <= addDays(w, 6) ? today : w);
  };
  // Step one day at a time (phones), crossing into the next or previous week when needed.
  const stepDay = (n) => {
    const d = addDays(day, n);
    if (d < firstDate || d > lastDate) return;
    setDay(d);
    if (d < week || d > addDays(week, 6)) setWeek(weekStart(d));
  };
  const swipe = useMemo(() => ({ x: 0, y: 0 }), []);
  const onTouchStart = (e) => { swipe.x = e.touches[0].clientX; swipe.y = e.touches[0].clientY; };
  const onTouchEnd = (e) => {
    if (innerWidth > 1100) return;
    const dx = e.changedTouches[0].clientX - swipe.x, dy = e.changedTouches[0].clientY - swipe.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 1.5 * Math.abs(dy)) stepDay(dx < 0 ? 1 : -1);
  };
  const dayCount = byDay.get(day)?.length ?? 0;
  const filtering = !!(filters.q.trim() || filters.formats.size || filters.mine);
  const classDates = useMemo(() => new Set(data.classes.map((c) => c.local_date)), [data]);
  const closed = (d) => d >= firstDate && d <= lastDate && !classDates.has(d);

  const toggleFormat = (k) => {
    const s = new Set(filters.formats);
    s.has(k) ? s.delete(k) : s.add(k);
    setFilters({ ...filters, formats: s });
  };
  const rangeLabel = `${ymdLabel(days[0], { month: "short", day: "numeric" })} – ${ymdLabel(days[6], { month: "short", day: "numeric" })}`;

  return html`
    <section class="schedule">
      <div class="toolbar">
        <div class="weeknav">
          <button class="icon-btn" onClick=${() => go(-1)} disabled=${week <= weekStart(firstDate)} aria-label="Previous week"><${Icon} name="chevL" /></button>
          <div class="weeklabel">${rangeLabel}</div>
          <button class="icon-btn" onClick=${() => go(1)} disabled=${addDays(week, 7) > lastDate} aria-label="Next week"><${Icon} name="chevR" /></button>
          <button class="btn btn-ghost btn-sm" onClick=${() => { setWeek(weekStart(today)); setDay(today); }}>Today</button>
        </div>
        <div class="filters">
          <label class="search"><${Icon} name="search" /><input placeholder="Search classes, instructors…" value=${filters.q}
            onInput=${(e) => setFilters({ ...filters, q: e.target.value })} /></label>
          <div class="chips">
            <button class="chip chip-mine ${filters.mine ? "on" : ""}" onClick=${() => setFilters({ ...filters, mine: !filters.mine })}>
              <${Icon} name="user" size=${13} />My classes</button>
            ${Object.entries(FORMATS).map(([k, f]) => html`
              <button class="chip ${filters.formats.has(k) ? "on" : ""}" style=${{ "--fc": f.color }} onClick=${() => toggleFormat(k)}>
                <span class="dot"></span>${f.label}</button>`)}
          </div>
        </div>
      </div>

      <div class="daybar">
        <div class="daytabs">
          ${days.map((d) => html`
            <button class="daytab ${d === day ? "on" : ""} ${d === today ? "today" : ""}" onClick=${() => setDay(d)}>
              <span>${SHORT_DAYS[weekdayOf(d)]}</span><b>${Number(d.slice(8))}</b>
              ${byDay.get(d).some((c) => ["booked", "waitlisted", "scheduled"].includes(classState(c, data.reqBySlot.get(c.slot_id), now))) && html`<i></i>`}
            </button>`)}
        </div>
        <div class="daylabel">
          <button class="icon-btn" onClick=${() => stepDay(-1)} disabled=${day <= firstDate} aria-label="Previous day"><${Icon} name="chevL" /></button>
          <span><b>${ymdLabel(day, { weekday: "long", month: "long", day: "numeric" })}</b>${day === today ? " · Today" : ""}<small>${dayCount} ${dayCount === 1 ? "class" : "classes"}</small></span>
          <button class="icon-btn" onClick=${() => stepDay(1)} disabled=${day >= lastDate} aria-label="Next day"><${Icon} name="chevR" /></button>
        </div>
      </div>

      ${filtering && shown.length === 0 && html`<div class="empty no-match" key=${"nm" + week}><${EmptyMascot} kind="shrug" />No classes this week match your search or filters.</div>`}
      <div class="week" onTouchStart=${onTouchStart} onTouchEnd=${onTouchEnd}>
        ${days.map((d) => html`
          <div class="day ${d === day ? "on" : ""} ${d < today ? "is-past" : ""}" key=${d}>
            <div class="day-head ${d === today ? "today" : ""}">
              <span>${SHORT_DAYS[weekdayOf(d)]}</span><b>${Number(d.slice(8))}</b><small>${ymdLabel(d, { month: "short" })}</small>
            </div>
            <div class="day-list">
              ${byDay.get(d).length === 0 && html`<div class="empty-day">${closed(d) && html`<${Hammock} ymd=${d} key=${d} />`}No classes</div>`}
              ${byDay.get(d).map((c) => html`<${ClassCard} key=${c.slot_id} c=${c} now=${now}
                  req=${data.reqBySlot.get(c.slot_id)} rule=${data.ruleByKey.get(ruleKey(c.name, c.weekday, c.local_time))}
                  remind=${data.remBySlot.get(c.slot_id)} onOpen=${onOpen} />`)}
            </div>
          </div>`)}
      </div>
    </section>`;
}

// ---------------------------------------------------------------------------
// Class details panel

// Open pop-ups add a history entry, so the phone's Back gesture or the browser's
// Back button closes the pop-up instead of leaving the page. Also locks the page
// behind it from scrolling, and closes on Escape.
function useModal(onClose) {
  useEffect(() => {
    let popped = false;
    history.pushState({ ccModal: true }, "");
    const onPop = () => { popped = true; onClose(); };
    const onKey = (e) => e.key === "Escape" && onClose();
    addEventListener("popstate", onPop);
    addEventListener("keydown", onKey);
    document.documentElement.classList.add("modal-open");
    return () => {
      removeEventListener("popstate", onPop);
      removeEventListener("keydown", onKey);
      document.documentElement.classList.remove("modal-open");
      if (!popped && history.state?.ccModal) history.back();
    };
  }, []);
}

// On phones the class panel is a bottom sheet: drag it down (from its top, or
// anywhere once it's scrolled to the top) to close it.
function useSwipeToClose(ref, onClose) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let y0 = null, dy = 0, t0 = 0, dragging = false;
    const phone = () => matchMedia("(max-width: 720px)").matches;
    const start = (e) => {
      if (!phone() || e.touches.length !== 1 || el.scrollTop > 0) return;
      if (e.target.closest("input, select, textarea")) return;
      y0 = e.touches[0].clientY; dy = 0; t0 = Date.now(); dragging = false;
    };
    const move = (e) => {
      if (y0 == null) return;
      dy = e.touches[0].clientY - y0;
      if (!dragging && (dy < 6 || el.scrollTop > 0)) { if (dy < 0) y0 = null; return; }
      dragging = true;
      e.preventDefault();
      el.style.transition = "none";
      el.style.transform = `translateY(${Math.max(0, dy)}px)`;
    };
    const end = () => {
      if (y0 == null) return;
      y0 = null;
      if (!dragging) return;
      const fast = dy > 40 && dy / Math.max(1, Date.now() - t0) > 0.5;
      el.style.transition = "transform .2s ease-out";
      if (dy > el.offsetHeight * 0.25 || dy > 140 || fast) {
        el.style.transform = "translateY(100%)";
        setTimeout(onClose, 180);
      } else {
        el.style.transform = "";
      }
    };
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", end);
    return () => {
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", end);
      el.removeEventListener("touchcancel", end);
    };
  }, []);
}

// The weekly box's line for a class without a weekly auto-book, with the popular-class limit if it has one.
function weeklyNote(c, lim, now) {
  const plain = `Book ${c.name} automatically each week as soon as it opens.`;
  if (!lim?.room) return plain;
  const { cap, free } = lim.room;
  if (lim.mine?.expires_at) return `A weekly spot opened and it's held for you until ${fDayTime.format(new Date(lim.mine.expires_at))}.`;
  if (lim.mine) return `Popular class: all ${cap} weekly spots are taken. You're number ${lim.mine.pos} in line, and we'll let you know when one opens.`;
  if (free > 0) return `${plain} Popular class: ${free} of ${cap} weekly spots left.`;
  return `Popular class: all ${cap} weekly AutoBook spots are taken. Get notified when one opens.`;
}

// Whether a class uses one of the member's weekly AutoBook spots (0026_free_autobooks.sql).
// Null when that isn't known (still loading, or the lookup failed); a class with no record yet counts.
const isCapped = (data) => !(data.profile.is_admin || data.profile.trusted);
const countsToward = (data, name, weekday, t) =>
  !data.quotaByKey ? null : data.quotaByKey.get(ruleKey(name, weekday, t))?.counts ?? true;
const quotaWhy = (x, popular) => popular ? "it's a popular class"
  : !x || x.o === "counts" || x.held < 2 ? "" : x.filled ? `it filled ${x.filled} of the last ${x.held} times` : "";
function quotaNote(data, c, popular) {
  if (!data.quotaByKey || !isCapped(data)) return "";
  const x = data.quotaByKey.get(ruleKey(c.name, c.weekday, c.local_time));
  const lim = data.settings?.weekly_limit ?? CFG.weeklyLimit ?? 4;
  if (x && !x.counts) return `Rarely fills, so it doesn't count toward your ${lim}.`;
  const why = quotaWhy(x, popular);
  return `Uses 1 of your ${lim}${why ? `: ${why}` : ""}.`;
}
// "Using 2 of 6, plus 5 that don't count": the active weekly classes, split by whether they count.
function quotaUse(data) {
  const on = data.rules.filter((r) => r.active);
  const free = on.filter((r) => countsToward(data, r.class_name, r.weekday, r.local_time) === false).length;
  return { used: on.length - free, free, all: on.length, lim: data.settings?.weekly_limit ?? CFG.weeklyLimit ?? 4,
    total: data.settings?.total_limit ?? CFG.totalLimit ?? 15 };
}
const quotaText = ({ used, free, lim }) => `Using ${used} of ${lim}${free ? `, plus ${free} that ${free === 1 ? "doesn't" : "don't"} count` : ""}`;

// The stick figure (web/mascot.js, loaded only when he appears). Each spot has its own odds, and
// never misses more than `cap` times in a row. Adding ?mascot to the address brings him every time
// (?mascot=aqua, cycle, yoga… picks the workout in class details). Never with reduced motion.
const MASCOT_JS = "./mascot.js?v=20261231c";
const mascotOK = () => !matchMedia("(prefers-reduced-motion: reduce)").matches;
// Arrived from a member's invite link (?invite=<code>)? Keep the code for the welcome screen.
try {
  const code = new URLSearchParams(location.search).get("invite");
  if (code && /^[0-9a-f]{8}$/i.test(code)) localStorage.setItem("cc.invite", code.toLowerCase());
} catch { /* private mode */ }
const inviteCode = () => { try { return localStorage.getItem("cc.invite") || ""; } catch { return ""; } };
const mascotForced = () => /[?&]mascot\b/.test(location.search);
function mascotTurn(spot = "class", odds = 0.2, cap = 8) {
  if (!mascotOK()) return false;
  if (mascotForced()) return true;
  const key = spot === "class" ? "cc.mascotMiss" : `cc.mascotMiss.${spot}`;
  try {
    const miss = Number(localStorage.getItem(key)) || 0;
    const go = miss >= cap || Math.random() < odds;
    localStorage.setItem(key, go ? "0" : String(miss + 1));
    return go;
  } catch { return Math.random() < odds; }
}
// Plays him in ref's element once `go` is set: start(module, element) returns his cleanup.
function useMascot(ref, go, start, delay = 0) {
  useEffect(() => {
    if (!go || !ref.current) return;
    let off = null, gone = false;
    const t = setTimeout(() => import(MASCOT_JS).then((m) => { if (!gone && ref.current) off = start(m, ref.current); }).catch(() => {}), delay);
    return () => { gone = true; clearTimeout(t); off?.(); };
  }, [go]);
}
// A friend joined from your invite link: a card with a high-five, once per new friend on this device.
function FriendJoined({ data }) {
  const [fresh, setFresh] = useState(() => {
    if (/[?&]mascot=joined\b/.test(location.search)) return (data.invitees ?? []).slice(-1);
    const seen = (() => { try { return localStorage.getItem("cc.friendJoined") || ""; } catch { return "~"; } })();
    const recent = Date.now() - 14 * 86400e3;
    const list = (data.invitees ?? []).filter((f) => f.joined > seen && new Date(f.joined) > recent);
    const last = (data.invitees ?? []).map((f) => f.joined).sort().at(-1);
    try { if (last && last > seen) localStorage.setItem("cc.friendJoined", last); } catch { /* private mode */ }
    return list;
  });
  const stage = useRef(null);
  useMascot(stage, fresh.length > 0 && mascotOK(), (m, el) => m.cameo(el, "highfive"), 500);
  if (!fresh.length) return null;
  const names = fresh.map((f) => f.name || "A friend");
  const who = names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
  return html`
    <div class="friend-joined">
      <div class="friend-five"><div class="mascot-stage" ref=${stage}></div></div>
      <div class="notice good">
        <${Icon} name="userPlus" /><span><b>${who}</b> joined ClassClaim from your invite.</span>
        <button class="btn btn-ghost btn-sm" aria-label="Dismiss" onClick=${() => setFresh([])}><${Icon} name="x" size=${14} /></button>
      </div>
    </div>`;
}

// A small appearance in an empty list: a shrug, a stretch or calm. About half the time.
function EmptyMascot({ kind }) {
  const ref = useRef(null);
  const [go] = useState(() => mascotTurn("empty", 0.5, 2));
  useMascot(ref, go, (m, el) => m.emptyCameo(el, kind), 200);
  return go ? html`<div class="empty-mascot" ref=${ref} aria-hidden="true"></div>` : null;
}
// A day with no classes at all: he naps in a hammock (Santa hat in December).
function Hammock({ ymd }) {
  const ref = useRef(null);
  useMascot(ref, mascotOK(), (m, el) => m.hammock(el, { santa: ymd.slice(5, 7) === "12" }), 300);
  return mascotOK() ? html`<div class="hammock" ref=${ref} aria-hidden="true"></div>` : null;
}

function ClassPanel({ c, data, now, busy, actions, onClose, hint }) {
  const [waitlist, setWaitlist] = useState(true);
  const sheet = useRef(null);
  useModal(onClose);
  useSwipeToClose(sheet, onClose);
  // Now and then the stick figure runs out onto the AutoBook box and does a workout that fits the class.
  // A class taken off the schedule has no AutoBook box, so he runs along the top of the notice instead.
  // And now and then he cheers when AutoBook goes on or the class gets booked.
  const stage = useRef(null), playing = useRef(null);
  const play = (kindOf, delay) => {
    let gone = false, mine = null;
    const t = setTimeout(() => import(MASCOT_JS).then((m) => {
      if (gone || !stage.current) return;
      playing.current?.();
      mine = playing.current = m.cameo(stage.current, kindOf(m));
    }).catch(() => {}), delay);
    return () => { gone = true; clearTimeout(t); if (mine) { if (playing.current === mine) { mine(); playing.current = null; } } };
  };
  useEffect(() => {
    if (!c || !mascotTurn()) return;
    return play((m) => new URLSearchParams(location.search).get("mascot") || m.mascotKind(c.name, c.format), 650);
  }, [c?.slot_id]);
  const good = c ? [!!data.ruleByKey.get(ruleKey(c.name, c.weekday, c.local_time))?.active,
    ["booked", "scheduled"].includes(classState(c, data.reqBySlot.get(c.slot_id), now))] : [false, false];
  const was = useRef(null);
  const [cheer, setCheer] = useState(0);
  useEffect(() => {
    const before = was.current;
    was.current = { slot: c?.slot_id, good };
    if (before?.slot === c?.slot_id && good.some((g, i) => g && !before.good[i]) && mascotTurn("cheer", 0.34, 4)) setCheer((n) => n + 1);
  }, [c?.slot_id, good[0], good[1]]);
  useEffect(() => { if (cheer) return play(() => "celebrate", 250); }, [cheer]);
  if (!c) return null;
  const req = data.reqBySlot.get(c.slot_id);
  const rule = data.ruleByKey.get(ruleKey(c.name, c.weekday, c.local_time));
  const remRule = data.remRuleByKey.get(ruleKey(c.name, c.weekday, c.local_time));
  const remind = data.remBySlot.get(c.slot_id);
  const lim = data.limitByKey.get(ruleKey(c.name, c.weekday, c.local_time));
  const quota = quotaNote(data, c, !!lim);
  const qx = data.quotaByKey?.get(ruleKey(c.name, c.weekday, c.local_time));
  const state = classState(c, req, now);
  // Popular class: room left for a one-off auto-book on this date (null when not limited).
  const slotFree = lim ? lim.slots?.[String(c.slot_id)] : null;
  const oneOffFull = state === "not_open" && !req?.rule_id && slotFree != null && slotFree <= 0
    && !(req && req.status === "scheduled");
  const f = fmtInfo(c.format);
  const opens = fDayTime.format(new Date(c.opens_at));

  let action = null;
  if (state === "booked" || state === "waitlisted") {
    action = html`
      <div class="status-box good">
        <b>${state === "booked" ? "You're booked." : "You're on the waitlist."}</b>
        ${req?.stand_in_for && html`<span>Booked in place of your weekly ${req.stand_in_for}: same time and room, listed under a different name.</span>`}
        <span>${req?.message || ""}</span>
        ${state === "waitlisted" && data.aheadBySlot.has(c.slot_id) && html`<span class="fine">${aheadText(data.aheadBySlot.get(c.slot_id))}${c.waitlist ? ` ${c.waitlist} waiting in total.` : ""}${" People who joined on the class site directly aren't counted."}</span>`}
      </div>
      <button class="btn btn-danger" disabled=${busy} onClick=${() => confirm(state === "booked" ? `Give up your spot in ${c.name}?` : `Leave the waitlist for ${c.name}?`) && actions.cancel(c)}>
        ${state === "booked" ? "Unbook me" : "Leave the waitlist"}</button>`;
  } else if (state === "scheduled") {
    action = html`
      <div class="status-box info"><b>AutoBook is on.</b><span>We'll book this the moment it opens: ${opens}.</span>
        ${req?.stand_in_for && html`<span>It's in place of your weekly ${req.stand_in_for}: same time and room, listed under a different name this week.</span>`}</div>
      <button class="btn btn-ghost" disabled=${busy} onClick=${() => actions.cancel(c)}>Don't AutoBook this one</button>`;
  } else if (state === "in_progress") {
    action = html`<div class="status-box info"><b>Booking now…</b><span>This usually takes a few seconds.</span></div>`;
  } else if (state === "not_open" || state === "open" || state === "full") {
    const isOpen = state !== "not_open";
    action = html`
      ${req && ["failed", "cancelled", "skipped", "class_removed"].includes(req.status) && html`
        <div class="status-box ${req.status === "failed" ? "bad" : "muted"}"><b>${STATUS[reqLabel(req, c, now)].label}</b><span>${reqNote(req, reqLabel(req, c, now))}</span></div>`}
      ${!isOpen && remind && html`<div class="status-box info"><b>Reminder set.</b><span>We'll notify you the moment booking opens (${opens}) with a button to book.</span></div>`}
      ${oneOffFull ? html`
        <div class="status-box muted"><b>AutoBook spots for this date are taken.</b>
          <span>This is a popular class, so only ${lim.room?.cap ?? "some"} of its spots can be booked by AutoBook. The rest are left for people who book by hand. Booking opens ${opens}.</span></div>` : html`
      <button class="btn btn-primary" disabled=${busy} onClick=${() => actions.request(c, waitlist)}>
        <${Icon} name=${isOpen ? "check" : "bolt"} />
        ${state === "full" ? "Join the waitlist" : isOpen ? "Book now" : remind ? "AutoBook it instead" : "AutoBook when it opens"}</button>`}
      ${!isOpen && !remind && !oneOffFull && html`<p class="fine">Booking opens ${opens}. We'll grab your spot right then.</p>`}
      ${state !== "full" && !oneOffFull && html`<label class="check"><input type="checkbox" checked=${waitlist} onChange=${(e) => setWaitlist(e.target.checked)} />
        If it's full, put me on the waitlist</label>`}
      ${!isOpen && (remind
        ? html`<button class="btn btn-ghost" disabled=${busy} onClick=${() => actions.cancelReminder(remind, c)}>Turn off the reminder</button>`
        : html`<button class="btn btn-ghost" disabled=${busy} onClick=${() => actions.addReminder(c)}><${Icon} name="bell" />Just remind me when it opens</button>`)}`;
  } else if (state === "removed") {
    const started = new Date(c.starts_at) <= now;
    action = html`<div class="status-box bad"><b>This class was removed from the schedule.</b></div>
      ${data.profile.is_admin && started && html`
        <div class="admin-limit fine">
          <span><b>Admin:</b> Removed by mistake, but the class was held? Mark it as held so it shows as attended and counts for streaks and badges.</span>
          <button class="btn btn-ghost btn-sm" disabled=${busy}
            onClick=${() => confirm(`Mark ${c.name} on ${fDay.format(new Date(c.starts_at))} as held?`) && actions.classHappened(c)}>This class happened</button>
        </div>`}`;
  }

  return html`
    <div class="scrim" onClick=${onClose}></div>
    <aside class="panel" ref=${sheet} role="dialog" aria-modal="true" aria-label=${c.name} style=${{ "--fc": f.color }}>
      <div class="sheet-handle" aria-hidden="true"></div>
      <button class="icon-btn panel-close" onClick=${onClose} aria-label="Close"><${Icon} name="close" size=${20} /></button>
      <div class="panel-format"><span class="dot"></span>${f.label}</div>
      <h2>${c.name}</h2>
      <div class="panel-facts">
        <div><${Icon} name="clock" />${fDay.format(new Date(c.starts_at))} · ${timeRange(c.starts_at, c.ends_at)}</div>
        ${c.instructor && html`<div><${Icon} name="user" />${c.instructor}</div>`}
        ${c.room && html`<div><${Icon} name="pin" />${c.room}</div>`}
      </div>
      ${!state.startsWith("past") && state !== "removed" && html`<div class="panel-cap"><${Capacity} c=${c} /><span class="fine">${c.booked} of ${c.capacity} booked</span></div>`}
      ${state === "removed" && html`<div class="mascot-stage on-notice" ref=${stage} key="notice"></div>`}
      <div class="panel-actions">${action}</div>
      ${hint}

      ${state !== "removed" && html`
        <div class="mascot-stage" ref=${stage}></div>
        <div class="weekly">
          <div>
            <b><${Icon} name="repeat" /> Every ${DAYS[c.weekday]} at ${hhmmLabel(c.local_time)}</b>
            <span class="fine">${rule?.active ? "On AutoBook every week." : rule ? "AutoBook is paused for this class." : weeklyNote(c, lim, now)}</span>
            ${quota && html`<span class="fine">${quota}</span>`}
          </div>
          ${rule
            ? html`<button class="btn btn-ghost btn-sm" disabled=${busy} onClick=${() => actions.deleteRule(rule)}>Turn off</button>`
            : !lim || lim.room?.free > 0 || lim.mine?.expires_at
              ? html`<button class="btn btn-soft btn-sm" disabled=${busy} onClick=${() => actions.addRule(c)}>AutoBook weekly</button>`
              : lim.mine
                ? html`<button class="btn btn-ghost btn-sm" disabled=${busy} onClick=${() => actions.leaveLine(c)}>Leave the line</button>`
                : html`<button class="btn btn-soft btn-sm" disabled=${busy} onClick=${() => actions.joinLine(c)}><${Icon} name="bell" />Notify me</button>`}
        </div>
        ${!rule && html`<div class="weekly weekly-remind">
          <div>
            <b><${Icon} name="bell" /> Weekly reminder</b>
            <span class="fine">${remRule ? `Reminding you every ${DAYS[c.weekday]} when booking opens.` : "Rather book it yourself? Get a reminder each week the moment booking opens."}</span>
          </div>
          ${remRule
            ? html`<button class="btn btn-ghost btn-sm" disabled=${busy} onClick=${() => actions.deleteReminderRule(remRule)}>Turn off</button>`
            : html`<button class="btn btn-ghost btn-sm" disabled=${busy} onClick=${() => actions.addReminderRule(c)}>Remind me</button>`}
        </div>`}`}

      ${c.description && html`<p class="desc">${c.description}</p>`}
      ${data.profile.is_admin && state !== "removed" && html`
        <div class="admin-limit fine">
          <span><b>Admin:</b> ${lim ? `Popular class. AutoBook is limited${lim.room ? ` to ${lim.room.cap} spots` : ""}.` : "No AutoBook limit on this class."}</span>
          <button class="btn btn-ghost btn-sm" disabled=${busy}
            onClick=${() => actions.setClassLimit(c, !lim)}>${lim ? "Remove limit" : "Limit as popular"}</button>
        </div>
        ${data.quotaByKey && !lim && html`<div class="admin-limit fine">
          <span><b>Weekly limit:</b> ${qx && !qx.counts ? "Doesn't count" : "Counts"} toward members' limit. ${qx?.held ? `Filled ${qx.filled} of the last ${qx.held} times.` : "No history yet."}</span>
          <select class="select-sm" aria-label="Counts toward the weekly limit" disabled=${busy} value=${qx?.o ?? "auto"} onChange=${(e) => actions.setClassQuota(c, e.target.value)}>
            <option value="auto">Automatic</option><option value="free">Doesn't count</option><option value="counts">Counts</option>
          </select>
        </div>`}`}
    </aside>`;
}

// ---------------------------------------------------------------------------
// My plan

// Monthly check-in for weekly auto-booking (the server's rules are in 0007_monthly_checkin.sql):
// on the 1st, rules last confirmed more than 14 days before it need confirming by the end of the 5th.
const CHECKIN_LAST_DAY = 5;
const localMidnight = (y, m, d) => {
  const noon = Date.UTC(y, m - 1, d, 12);
  const p = Object.fromEntries(fmt({ year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23" })
    .formatToParts(new Date(noon)).map((x) => [x.type, Number(x.value)]));
  const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour) - noon; // local minus UTC
  return new Date(Date.UTC(y, m - 1, d) - offset);
};
function checkinState(data, now) {
  const active = data.rules.filter((r) => r.active);
  if (!active.length) return null;
  const exempt = !!(data.profile.is_admin || data.profile.trusted);
  const [y, m, d] = fYmd.format(now).split("-").map(Number);
  const cutoff = (yy, mm) => localMidnight(yy, mm, 1).getTime() - 14 * 86400e3;
  const stale = (r, yy, mm) => !r.lapsed && new Date(r.confirmed_at || 0).getTime() < cutoff(yy, mm);
  const pending = exempt ? [] : active.filter((r) => stale(r, y, m));
  const due = d <= CHECKIN_LAST_DAY && pending.length > 0;
  // Next check-in: the first upcoming 1st where any kept rule needs confirming again.
  let next = null;
  for (let i = 1; i <= 3 && !next; i++) {
    const yy = y + Math.floor((m - 1 + i) / 12), mm = ((m - 1 + i) % 12) + 1;
    if (active.some((r) => stale(r, yy, mm))) next = localMidnight(yy, mm, 1);
  }
  return {
    exempt, due, pending, pendingIds: new Set(pending.map((r) => r.id)),
    lapsed: active.filter((r) => r.lapsed),
    daysLeft: CHECKIN_LAST_DAY - d + 1,
    deadline: ymdLabel(`${y}-${String(m).padStart(2, "0")}-${String(CHECKIN_LAST_DAY).padStart(2, "0")}`, { weekday: "short", month: "short", day: "numeric" }),
    next,
  };
}

function CheckinBanner({ data, now, actions, busy, review }) {
  const ck = checkinState(data, now);
  if (!ck?.due) return null;
  const n = ck.pending.length;
  return html`<div class="notice checkin">
    <${Icon} name="repeat" />
    <span><b>Monthly check-in:</b> keep your ${n === 1 ? "weekly class" : `${n} weekly classes`} on AutoBook?${" "}${ck.daysLeft <= 1 ? "Today is the last day." : `Confirm by ${ck.deadline} (${ck.daysLeft} days left).`}</span>
    <span class="notice-actions">
      ${review && html`<a class="btn btn-ghost btn-sm" href="#/plan">Review</a>`}
      <button class="btn btn-primary btn-sm" disabled=${busy} onClick=${() => actions.confirmRules(null)}>${n === 1 ? "Keep it" : "Keep all"}</button>
    </span>
  </div>`;
}

// Waitlist position among ClassClaim members only (others on the class site can't be seen).
const aheadText = (n) => n === 0 ? "You're the first ClassClaim member on this waitlist."
  : `${n} ClassClaim member${n === 1 ? " is" : "s are"} ahead of you on this waitlist.`;
const aheadShort = (n) => n === 0 ? "First ClassClaim member" : `${n} ClassClaim member${n === 1 ? "" : "s"} ahead`;

// The AI coach, at the top of My classes: one personal line a day written by the server (about their
// streak, badges and classes), a heads-up when needed, and now and then a class suggestion.
const COACH_GOALS = ["Strength", "Cardio", "Yoga and stretch", "Water", "Low impact", "Mornings", "Evenings", "Weekends"];
// The words on his sign, remembering the last one so it changes each time.
function nextSign(data) {
  let last = null;
  try { last = localStorage.getItem("cc.coachSign"); } catch { /* private mode */ }
  const sign = pickSign(data, { last });
  try { localStorage.setItem("cc.coachSign", sign); } catch { /* private mode */ }
  return sign;
}
function CoachLine({ data, onOpen, actions, busy }) {
  const n = data.coach?.notes?.[0];
  const [open, setOpen] = useState(false);
  // Now and then he peeks over the top of the tile and holds up a sign.
  const stage = useRef(null);
  const [guy] = useState(() => mascotTurn("coach", 0.25, 6));
  useMascot(stage, guy && !!n?.line, (m, el) => m.cameo(el, "peek", { sign: nextSign(data) }), 450);
  if (data.settings?.coach_enabled === false || !n?.line) return null;
  const hasPick = n.suggestion && n.suggestion_slot != null && data.classes.some((c) => c.slot_id === n.suggestion_slot);
  const extra = [n.heads_up && "heads-up", hasPick && "idea"].filter(Boolean);
  return html`
    <div class="coach-wrap"><div class="mascot-stage" ref=${stage} aria-hidden="true"></div>
    <button class="coach-tile" onClick=${() => setOpen(true)} aria-haspopup="dialog" aria-label=${"Your ClassClaim Coach: " + n.line.replace(/[.!?]?$/, ".") + " Open for more."}>
      <span class="coach-badge" aria-hidden="true"><${Icon} name="sparkle" size=${18} /></span>
      <span class="coach-tile-body">
        <span class="coach-title">Your ClassClaim Coach</span>
        <span class="coach-hello">${n.line}</span>
        ${n.more && html`<span class="coach-peek">${n.more}</span>`}
        <span class="coach-tile-foot">
          ${extra.includes("heads-up") && html`<span class="coach-tag warn"><${Icon} name="alert" size=${12} />Heads-up</span>`}
          ${extra.includes("idea") && html`<span class="coach-tag">A class idea</span>`}
          <span class="coach-open">Read more<${Icon} name="chevR" size=${15} /></span>
        </span>
      </span>
    </button></div>
    ${open && html`<${CoachDialog} data=${data} n=${n} onOpen=${onOpen} actions=${actions} busy=${busy} onClose=${() => setOpen(false)} />`}`;
}

// The coach, opened: today's note in full, a heads-up, the class idea, and the member's goals.
function CoachDialog({ data, n, onOpen, actions, busy, onClose }) {
  useModal(onClose);
  // Easter eggs: pull the card up. Loaded only once the card is open.
  const card = useRef(null);
  useEffect(() => {
    let off = null, gone = false;
    import("./coach-egg.js?v=20261231c").then((m) => { if (!gone) off = m.coachEgg(card.current); }).catch(() => {});
    return () => { gone = true; off?.(); };
  }, []);
  const goals = data.profile.coach_goals;
  const [settings, setSettings] = useState(false);
  const [picked, setPicked] = useState(goals ?? []);
  const [asking, setAsking] = useState(false);
  const [waved, setWaved] = useState(null); // the generated_at whose suggestion was waved off
  const skips = data.coachSkips ?? [];
  const skipLabel = (k) => k.kind === "class" ? k.class_name : `${DAYS[k.weekday]}s at ${hhmmLabel(k.local_time)}`;
  const byId = new Map(data.classes.map((c) => [c.slot_id, c]));
  const warn = n.heads_up_slot != null ? byId.get(n.heads_up_slot) : null;
  const pick = n.suggestion && waved !== data.coach.generated_at ? byId.get(n.suggestion_slot) : null;
  // Close first (that steps back past the pop-up's history entry), then open the class.
  const see = (slot) => {
    if (history.state?.ccModal) addEventListener("popstate", () => setTimeout(() => onOpen(slot)), { once: true });
    else setTimeout(() => onOpen(slot));
    onClose();
  };
  const notFor = (c, kind) => {
    setAsking(false); setWaved(data.coach.generated_at);
    actions.addCoachSkip(kind === "class" ? { kind, class_name: c.name } : { kind, weekday: c.weekday, local_time: c.local_time },
      kind === "class" ? `Got it. No more ${c.name} suggestions.` : `Got it. No more suggestions for ${DAYS[c.weekday]}s at ${hhmmLabel(c.local_time)}.`);
  };
  const toggle = (g) => setPicked(picked.includes(g) ? picked.filter((x) => x !== g) : [...picked, g]);
  const today = new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });

  return html`
    <div class="scrim" onClick=${onClose}></div>
    <div class="dialog coach-dialog" ref=${card} role="dialog" aria-modal="true" aria-labelledby="coach-title">
      <button class="icon-btn dialog-close" onClick=${onClose} aria-label="Close"><${Icon} name="close" /></button>
      <div class="coach-head">
        <span class="coach-badge big" aria-hidden="true"><${Icon} name="sparkle" size=${22} /></span>
        <div><h2 id="coach-title">Your ClassClaim Coach</h2><span class="coach-date">${today}</span></div>
      </div>
      <p class="coach-big">${n.line}</p>
      ${n.more && html`<p class="coach-text">${n.more}</p>`}
      ${n.heads_up && html`<div class="coach-box warn"><${Icon} name="alert" size=${18} /><div><p>${n.heads_up}</p>
        ${warn && html`<button class="btn btn-ghost btn-sm" onClick=${() => see(warn.slot_id)}>See class</button>`}</div></div>`}
      ${pick && html`<div class="coach-box"><div><span class="coach-box-label">A class idea</span><p>${n.suggestion}</p>
        <div class="coach-ask">
          <button class="btn btn-primary btn-sm" onClick=${() => see(pick.slot_id)}>See class</button>
          ${!asking && html`<button class="btn btn-ghost btn-sm" disabled=${busy} onClick=${() => setAsking(true)}>Not for me</button>`}
        </div>
        ${asking && html`<div class="coach-ask"><span class="coach-sub">What's off?</span>
          <button class="btn btn-ghost btn-sm" disabled=${busy} onClick=${() => notFor(pick, "time")}>Wrong time</button>
          <button class="btn btn-ghost btn-sm" disabled=${busy} onClick=${() => notFor(pick, "class")}>Not my kind of class</button>
          <button class="coach-link coach-quiet" onClick=${() => setAsking(false)}>Cancel</button></div>`}</div></div>`}

      <div class="coach-settings">
        <button class="coach-goals-toggle" aria-expanded=${settings} onClick=${() => { setPicked(goals ?? []); setSettings(!settings); }}>
          <span><b>Your goals</b><span class="coach-sub">${goals?.length ? goals.join(", ") : "Tell the coach what you're interested in"}</span></span>
          <${Icon} name="chevR" size=${16} /></button>
        ${settings && html`<div class="coach-goals">
          <p class="coach-sub">What are you interested in? It helps the coach pick classes now and then.</p>
          <div class="coach-chips">${COACH_GOALS.map((g) => html`<button class="chip ${picked.includes(g) ? "on" : ""}" aria-pressed=${picked.includes(g)} onClick=${() => toggle(g)}>${g}</button>`)}</div>
          ${skips.length > 0 && html`
            <p class="coach-sub">Not suggested to you</p>
            <ul class="coach-skips">${skips.map((k) => html`<li key=${k.id}><span>${skipLabel(k)}</span>
              <button class="coach-link" disabled=${busy} onClick=${() => actions.removeCoachSkip(k, skipLabel(k))}>Undo</button></li>`)}</ul>`}
          <div class="coach-actions">
            <button class="btn btn-primary btn-sm" disabled=${busy}
              onClick=${async () => { await actions.setCoachGoals(picked); setSettings(false); }}>Save</button>
          </div></div>`}
      </div>
      <p class="coach-foot">Written by AI from your classes. A new note each day.</p>
    </div>`;
}

// How the streak works, in one or two sentences (holiday weeks need fewer classes; see badges.js).
const streakRule = (s) => `A streak is weeks in a row with at least ${s.usualGoal ?? s.goal} classes, Sunday to Saturday.${s.holiday
  ? ` This is a holiday week, so ${s.goal} class${s.goal === 1 ? "" : "es"} keeps it going.` : ""} Holiday closures and classes the Monon Center removes at the last minute never break it.`;

// The weekly streak, shown above My classes. Links to the Badges page.
function StreakChip({ b }) {
  const [open, setOpen] = useState(false);
  if (!b || b.total === 0) return null;
  const { current, goal, thisWeek, plannedThisWeek, safe } = b.streak;
  const left = Math.max(0, goal - thisWeek);
  const note = safe ? "this week counts"
    : left <= plannedThisWeek ? `${left} more this week, and you're booked`
    : `${left} more this week ${current > 0 ? "to keep it going" : "to start one"}`;
  return html`
    <button class="streak-chip" onClick=${() => setOpen(true)} aria-haspopup="dialog">
      <span class="streak-badge-icon small ${current > 0 ? "" : "cold"}" aria-hidden="true">🔥</span>
      <span class="streak-tile-body"><span class="streak-title">Your Streak</span>
        <b>${current > 0 ? `${current} week${current === 1 ? "" : "s"} in a row` : "No streak yet"}</b><span class="fine">${note}</span></span>
      <span class="streak-badges">${b.earnedCount} badge${b.earnedCount === 1 ? "" : "s"}<${Icon} name="chevR" size=${14} /></span>
    </button>
    ${open && html`<${StreakDialog} b=${b} onClose=${() => setOpen(false)} />`}`;
}

// The streak, opened: this week's progress, the badges closest to earning, and the latest one earned.
function StreakDialog({ b, onClose }) {
  useModal(onClose);
  // Easter egg: pull the card up. Loaded only once the card is open.
  const card = useRef(null);
  useEffect(() => {
    let off = null, gone = false;
    import("./stickman.js?v=20261231c").then((m) => { if (!gone) off = m.hangEgg(card.current); }).catch(() => {});
    return () => { gone = true; off?.(); };
  }, []);
  const { current, best, goal, thisWeek, plannedThisWeek, safe } = b.streak;
  const go = (e) => {
    e.preventDefault();
    if (history.state?.ccModal) addEventListener("popstate", () => { location.hash = "#/badges"; }, { once: true });
    else setTimeout(() => { location.hash = "#/badges"; });
    onClose();
  };
  const close = b.badges.filter((x) => x.progress && x.progress.need > 0)
    .sort((x, y) => (y.progress.have / y.progress.need) - (x.progress.have / x.progress.need)).slice(0, 3);
  const latest = b.badges.filter((x) => x.earned && x.earnedOn).sort((x, y) => y.earnedOn.localeCompare(x.earnedOn))[0];
  const when = (ymd) => ymdLabel(ymd, { month: "short", day: "numeric" });
  return html`
    <div class="scrim" onClick=${onClose}></div>
    <div class="dialog coach-dialog streak-dialog" ref=${card} role="dialog" aria-modal="true" aria-labelledby="streak-title">
      <button class="icon-btn dialog-close" onClick=${onClose} aria-label="Close"><${Icon} name="close" /></button>
      <div class="coach-head">
        <span class="streak-badge-icon ${current > 0 ? "" : "cold"}" aria-hidden="true">🔥</span>
        <div><h2 id="streak-title">Your Streak</h2><span class="coach-date">Best so far: ${best} week${best === 1 ? "" : "s"}</span></div>
      </div>
      <p class="coach-big">${current > 0 ? `${current} week${current === 1 ? "" : "s"} in a row` : "Start a streak this week"}</p>
      <div class="streak-week big">
        <div class="streak-dots">${Array.from({ length: goal }, (_, i) => html`<i class=${i < thisWeek ? "on" : i < thisWeek + plannedThisWeek ? "planned" : ""}></i>`)}</div>
        <span>${safe ? "This week counts. Nice!" : `${thisWeek} of ${goal} classes this week${plannedThisWeek ? `, ${plannedThisWeek} more booked` : ""}`}</span>
      </div>
      <p class="coach-text small">${streakRule(b.streak)}</p>
      ${close.length > 0 && html`<div class="coach-box streak-next"><div>
        <span class="coach-box-label">Closest badges</span>
        <ul class="mini-badges">${close.map((x) => html`<li key=${x.id}>
          <span class="mini-emoji" aria-hidden="true">${x.emoji}</span>
          <span class="mini-body"><b>${x.name}</b><${FillBar} value=${Math.min(1, x.progress.have / x.progress.need)} title="" /><span class="fine">${x.progress.text}</span></span>
        </li>`)}</ul></div></div>`}
      ${latest && html`<p class="streak-latest"><span aria-hidden="true">${latest.emoji}</span> Latest badge: <b>${latest.name}</b>, ${when(latest.earnedOn)}</p>`}
      <a class="btn btn-primary btn-block" href="#/badges" onClick=${go}>See all ${b.badges.length} badges<${Icon} name="chevR" size=${16} /></a>
    </div>`;
}

function BadgesView({ data }) {
  const b = data.badges;
  const { current, best, goal, thisWeek, plannedThisWeek, safe } = b.streak;
  const earned = b.badges.filter((x) => x.earned), rest = b.badges.filter((x) => !x.earned);
  const nice = (ymd) => ymd ? ymdLabel(ymd, { month: "short", day: "numeric", year: ymd.slice(0, 4) === String(new Date().getFullYear()) ? undefined : "numeric" }) : "";
  const isNew = (x) => (data.newBadges ?? []).some((a) => a.badge === x.id);
  const stage = useRef(null);
  const [medal] = useState(() => {
    if (!mascotOK()) return false;
    if (/[?&]mascot=badge\b/.test(location.search)) return true;
    const fresh = (data.newBadges ?? []).map((a) => a.awarded_at).sort().at(-1);
    try {
      if (!fresh || fresh <= (localStorage.getItem("cc.mascotBadge") || "")) return false;
      localStorage.setItem("cc.mascotBadge", fresh);
      return true;
    } catch { return false; }
  });
  useMascot(stage, medal, (m, el) => m.cameo(el, "badge"), 600);
  const card = (x) => html`
    <li class="badge-card ${x.earned ? "earned" : ""}" key=${x.id}>
      <div class="badge-emoji" aria-hidden="true">${x.emoji}</div>
      <div class="badge-body">
        <div class="badge-name">${x.name}${isNew(x) && html`<span class="pill pill-good">New</span>`}${x.levels > 1 && html`<span class="badge-level">${x.level > 0 ? `Level ${x.level} of ${x.levels}` : `${x.levels} levels`}</span>`}</div>
        <div class="badge-desc">${x.level === x.levels ? "Done! " : x.level > 0 ? "Next: " : ""}${x.desc}</div>
        ${x.progress && html`<div class="badge-progress"><${FillBar} value=${Math.min(1, x.progress.have / x.progress.need)} title="" /><span>${x.progress.text}</span></div>`}
        ${x.earned && html`<div class="badge-when">Earned ${nice(x.earnedOn)}</div>`}
      </div>
    </li>`;
  return html`
    <section class="badges-page">
      <h2>Badges</h2>
      <p class="lede">Just for fun, and just for you: nobody else sees these.</p>
      <div class="mascot-stage" ref=${stage}></div>
      <div class="streak-card">
        <div class="streak-big"><span class="streak-flame ${current > 0 ? "" : "cold"}">🔥</span><b>${current}</b><span>week${current === 1 ? "" : "s"} in a row</span></div>
        <div class="streak-week">
          <div class="streak-dots">${Array.from({ length: goal }, (_, i) => html`<i class=${i < thisWeek ? "on" : i < thisWeek + plannedThisWeek ? "planned" : ""}></i>`)}</div>
          <span>${safe ? "This week counts. Nice!" : `${thisWeek} of ${goal} classes this week${plannedThisWeek ? `, ${plannedThisWeek} more booked` : ""}`}</span>
        </div>
        <p class="fine">${streakRule(b.streak)} Best so far: ${best} week${best === 1 ? "" : "s"}.</p>
      </div>
      <div class="stats badge-stats">
        <div class="stat"><span class="stat-label">Classes taken</span><span class="stat-value">${b.total}</span></div>
        <div class="stat"><span class="stat-label">Badges earned</span><span class="stat-value">${b.earnedCount} <small>of ${b.badges.length}</small></span></div>
      </div>
      ${earned.length > 0 && html`<h3 class="sub-head">Earned</h3><ul class="badge-grid">${earned.map(card)}</ul>`}
      <h3 class="sub-head">${earned.length ? "Still to earn" : "Badges to earn"}</h3>
      <ul class="badge-grid">${rest.map(card)}</ul>
      <p class="fine">Counts classes you were booked into once they've started, whether you booked through ClassClaim or on the Monon schedule. Waitlists and cancelled classes don't count. ClassClaim can't tell whether you actually went, so it trusts you!</p>
    </section>`;
}

function PlanView({ data, now, onOpen, actions, busy, notifyLine }) {
  // Three tiles; each opens a card (a bottom sheet on phones).
  const [open, setOpen] = useState(null); // "coming" | "autobook" | "recent"
  const upcoming = data.requests
    .filter((r) => r.cls && !r.cls.removed_at && new Date(r.cls.starts_at) > now && ["scheduled", "in_progress", "booked", "waitlisted"].includes(r.status))
    .sort((a, b) => a.cls.starts_at.localeCompare(b.cls.starts_at));
  // Reminders for classes not yet open (skipping ones already set to auto-book).
  const reminding = data.reminders
    .filter((x) => x.status === "pending" && x.cls && new Date(x.cls.opens_at) > now && !upcoming.some((r) => r.slot_id === x.slot_id))
    .map((x) => ({ ...x, isReminder: true }));
  const coming = [...upcoming, ...reminding].sort((a, b) => a.cls.starts_at.localeCompare(b.cls.starts_at));
  const history = data.requests
    .filter((r) => r.cls && !upcoming.includes(r))
    .sort((a, b) => (b.completed_at || b.created_at || "").localeCompare(a.completed_at || a.created_at || ""))
    .slice(0, 40);

  // The rule's next class: one by its name, or a stand-in it booked (same time and room, renamed that week).
  const nextFor = (rule) => data.classes.find((c) => !c.removed_at && new Date(c.starts_at) > now &&
    (ruleKey(c.name, c.weekday, c.local_time) === ruleKey(rule.class_name, rule.weekday, rule.local_time) ||
     data.reqBySlot.get(c.slot_id)?.rule_id === rule.id));

  // Group what's coming up by day: Today, Tomorrow, then weekday names for this week, then dates.
  const today = fYmd.format(now);
  const dayDiff = (ymd) => Math.round((Date.parse(ymd + "T12:00:00Z") - Date.parse(today + "T12:00:00Z")) / 86400e3);
  const days = [];
  for (const r of coming) {
    const ymd = fYmd.format(new Date(r.cls.starts_at));
    if (days.at(-1)?.ymd !== ymd) days.push({ ymd, items: [] });
    days.at(-1).items.push(r);
  }
  const dayHead = (ymd) => {
    const n = dayDiff(ymd), d = new Date(ymd + "T12:00:00Z");
    const md = d.toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
    const wd = DAYS[d.getUTCDay()];
    return n === 0 ? ["Today", `${wd.slice(0, 3)}, ${md}`] : n === 1 ? ["Tomorrow", `${wd.slice(0, 3)}, ${md}`]
      : n < 7 ? [wd, md] : [`${wd.slice(0, 3)}, ${md}`, ""];
  };

  const ck = checkinState(data, now);
  const close = () => setOpen(null);
  // Open a class from inside a card: close the card first, then open the class panel.
  const see = (slot) => {
    if (history.state?.ccModal) addEventListener("popstate", () => setTimeout(() => onOpen(slot)), { once: true });
    else setTimeout(() => onOpen(slot));
    close();
  };
  const use = quotaUse(data);
  const capped = isCapped(data);
  const troubleCount = data.rules.filter((r) => (r.active && r.lapsed) || !nextFor(r) || (ck?.due && ck.pendingIds.has(r.id))).length;
  const next = coming[0];
  const nextWhen = next && (([h, sub]) => `${h}${h === "Today" || h === "Tomorrow" ? "" : sub ? " " + sub : ""} · ${time(next.cls.starts_at)}`)(dayHead(fYmd.format(new Date(next.cls.starts_at))));
  // AutoBook bookings still waiting for booking to open.
  const autoUpcoming = coming.filter((r) => !r.isReminder && r.status === "scheduled").length;
  const last = history[0];
  const lastStatus = last && reqLabel(last, last.cls, now);

  const offers = data.limits.filter((l) => l.mine?.expires_at && new Date(l.mine.expires_at) > now);

  return html`
    <${CoachLine} data=${data} onOpen=${onOpen} actions=${actions} busy=${busy} />
    ${offers.map((l) => html`<div class="notice checkin" key=${"offer" + l.n + l.w + l.t}>
      <${Icon} name="repeat" />
      <span><b>A weekly spot opened: ${l.n}</b>, ${DAYS[l.w]}s at ${hhmmLabel(l.t)}. It's held for you until ${fDayTime.format(new Date(l.mine.expires_at))}.</span>
      <span class="notice-actions">
        <button class="btn btn-ghost btn-sm" disabled=${busy} onClick=${() => actions.leaveLine({ name: l.n, weekday: l.w, local_time: l.t })}>No thanks</button>
        <button class="btn btn-primary btn-sm" disabled=${busy} onClick=${() => actions.addRule({ name: l.n, weekday: l.w, local_time: l.t })}>AutoBook every week</button>
      </span>
    </div>`)}
    ${ck?.due && html`<${CheckinBanner} data=${data} now=${now} actions=${actions} busy=${busy} />`}
    ${notifyLine}
    <${StreakChip} b=${data.badges} />
    <div class="tile-grid plan-tiles">
      <${Tile} icon="calendar" label="Coming up" onClick=${() => (coming.length ? setOpen("coming") : (location.hash = "#/schedule"))}
        title=${next ? next.cls.name : "Nothing coming up"}
        sub=${next ? nextWhen : "Open any class on the schedule to book it or set it to AutoBook."}
        foot=${next && html`<${Pill} status=${next.isReminder ? "reminder" : next.status} />`}
        more=${coming.length ? plural(coming.length, "class", "classes") : "Schedule"} />
      <${Tile} icon="repeat" label="AutoBook" tone=${troubleCount ? "warm" : ""} onClick=${() => setOpen("autobook")}
        title=${data.rules.length ? `${plural(data.rules.length, "weekly class", "weekly classes")}` : "Nothing on AutoBook yet"}
        sub=${[capped && data.rules.length ? quotaText(use) : "", data.reminderRules.length ? plural(data.reminderRules.length, "weekly reminder") : ""].filter(Boolean).join(" · ") || (data.rules.length ? "Booked the moment booking opens" : "Choose AutoBook on any class to book it every week")}
        foot=${troubleCount > 0 && html`<span class="coach-tag warn">${troubleCount} ${troubleCount === 1 ? "needs" : "need"} a look</span>`}
        more=${autoUpcoming ? `${autoUpcoming} upcoming` : data.rules.length ? "Manage" : "Set up"} />
      <${Tile} icon="clock" label="Recent activity" onClick=${() => setOpen("recent")}
        title=${last ? last.cls.name : "No activity yet"}
        sub=${last ? `${fDay.format(new Date(last.cls.starts_at))} · ${time(last.cls.starts_at)}` : "What ClassClaim booked, skipped or gave back shows up here."}
        foot=${last && html`<${Pill} status=${lastStatus} />`}
        more=${history.length ? "See all" : ""} />
    </div>

    ${open === "coming" && html`<${TileCard} icon="calendar" title="Coming up" sub=${coming.length ? plural(coming.length, "class", "classes") : "Nothing yet"} onClose=${close}>
      <div class="plan-card">
        ${coming.length === 0 && html`<div class="empty"><${EmptyMascot} kind="stretch" />Nothing booked or scheduled yet.</div>`}
        ${days.map(({ ymd, items }) => {
          const [head, sub] = dayHead(ymd);
          return html`
            <div class="day-group" key=${ymd}>
              <h3 class="plan-day">${head}${sub && html` <span>${sub}</span>`}</h3>
              <ul class="list">
                ${items.map((r) => html`
                  <li key=${r.id} onClick=${() => see(r.slot_id)} style=${{ "--fc": fmtInfo(r.cls.format).color }}>
                    <div class="list-when"><b>${time(r.cls.starts_at)}</b></div>
                    <div class="list-main"><b>${r.cls.name}</b><span>${[r.cls.instructor, r.cls.room].filter(Boolean).join(" · ")}</span>
                      ${r.stand_in_for && html`<span class="fine">In place of your weekly ${r.stand_in_for}</span>`}</div>
                    <div class="list-status">
                      <${Pill} status=${r.isReminder ? "reminder" : r.status} />
                      ${(r.isReminder || r.status === "scheduled") && html`<span class="fine">${opensLabel(r.cls.opens_at, now)}</span>`}
                      ${r.status === "waitlisted" && data.aheadBySlot.has(r.slot_id) && html`<span class="fine">${aheadShort(data.aheadBySlot.get(r.slot_id))}</span>`}
                    </div>
                  </li>`)}
              </ul>
            </div>`;
        })}
      </div>
    </${TileCard}>`}

    ${open === "autobook" && html`<${TileCard} icon="repeat" tone=${troubleCount ? "warm" : ""} title="AutoBook" sub=${data.rules.length ? plural(data.rules.length, "weekly class", "weekly classes") : "Nothing on AutoBook yet"} onClose=${close}>
      <div class="plan-card">
        <p class="lede">These classes are booked for you every week the moment booking opens.${capped && data.rules.length > 0
          ? use.used > use.lim ? ` ${use.used} count toward your limit of ${use.lim}, so you can't add another that counts until you're under it.` : ` ${quotaText(use)}.` : ""}</p>
        ${capped && data.quotaByKey && html`<p class="fine">Classes that rarely fill don't count toward your ${use.lim}. You can have up to ${use.total} in all.</p>`}
        ${(() => {
          if (!ck || ck.due) return null;
          if (ck.exempt) return html`<p class="fine checkin-line"><${Icon} name="check" size=${13} />${data.profile.is_admin ? "Admin" : "Trusted"} account: no monthly check-in needed.</p>`;
          return html`<p class="fine checkin-line"><${Icon} name="check" size=${13} />Checked in.${ck.next ? ` Next check-in ${fDay.format(ck.next)} (in ${Math.max(1, Math.ceil((ck.next - now) / 86400e3))} days).` : ""}${data.profile.confirm_email === false && html` Email reminders are off. <a href="#/plan" onClick=${(e) => { e.preventDefault(); actions.setConfirmEmail(true); }}>Turn on</a>`}</p>`;
        })()}
        ${data.rules.length === 0 && html`<div class="empty"><${EmptyMascot} kind="stretch" />No weekly classes yet. Open any class on the schedule and choose <b>AutoBook weekly</b>.</div>`}
        ${data.rules.map((r) => {
          const next = nextFor(r);
          const f = fmtInfo(next?.format);
          const needs = ck?.due && ck.pendingIds.has(r.id);
          return html`
            <div class="rule ${r.active && !r.lapsed ? "" : "is-paused"}" key=${r.id} style=${{ "--fc": f.color }}>
              <div class="rule-main">
                <b>${r.class_name}</b>
                <span>${DAYS[r.weekday]}s · ${hhmmLabel(r.local_time)}${capped && r.active && countsToward(data, r.class_name, r.weekday, r.local_time) === false ? " · Doesn't count" : ""}</span>
                ${next
                  ? html`<span class="fine">Next: ${fDay.format(new Date(next.starts_at))}${next.name.toLowerCase() !== r.class_name.toLowerCase() ? ` · listed as ${next.name}` : ""} · ${STATUS[classState(next, data.reqBySlot.get(next.slot_id), now)]?.label || opensLabel(next.opens_at, now)}</span>`
                  : html`<span class="warn-text"><${Icon} name="alert" size=${13} />Not on the upcoming schedule. It may have moved or been dropped.</span>`}
                ${r.active && r.lapsed && html`<span class="warn-text"><${Icon} name="alert" size=${13} />Paused: not confirmed at the monthly check-in.</span>`}
                ${needs && html`<span class="warn-text"><${Icon} name="repeat" size=${13} />Confirm by ${ck.deadline} to keep it.</span>`}
              </div>
              <div class="rule-actions">
                ${r.active && r.lapsed ? html`<button class="btn btn-soft btn-sm" disabled=${busy} onClick=${() => actions.confirmRules([r.id])}>Turn back on</button>`
                  : needs ? html`<button class="btn btn-soft btn-sm" disabled=${busy} onClick=${() => actions.confirmRules([r.id])}>Keep</button>`
                  : html`<label class="switch" title=${r.active ? "Pause" : "Resume"}>
                  <input type="checkbox" checked=${r.active} disabled=${busy} onChange=${(e) => actions.updateRule(r, { active: e.target.checked })} /><span></span>
                </label>`}
                <button class="icon-btn" disabled=${busy} onClick=${() => confirm(`Take ${r.class_name} off AutoBook?`) && actions.deleteRule(r)} aria-label="Remove"><${Icon} name="trash" /></button>
              </div>
            </div>`;
        })}
        ${data.reminderRules.length > 0 && html`
          <h3 class="sub-head mt">Reminders</h3>
          <p class="lede">You get a notification the moment booking opens, with a button to book. These don't count toward your weekly limit.</p>
          ${data.reminderRules.map((r) => {
            const next = data.classes.find((c) => !c.removed_at && new Date(c.opens_at) > now &&
              ruleKey(c.name, c.weekday, c.local_time) === ruleKey(r.class_name, r.weekday, r.local_time));
            return html`
              <div class="rule" key=${r.id} style=${{ "--fc": fmtInfo(next?.format).color }}>
                <div class="rule-main">
                  <b>${r.class_name}</b>
                  <span>${DAYS[r.weekday]}s · ${hhmmLabel(r.local_time)}</span>
                  ${next ? html`<span class="fine">Next reminder: ${fDayTime.format(new Date(next.opens_at))}</span>`
                    : html`<span class="warn-text"><${Icon} name="alert" size=${13} />Not on the upcoming schedule. It may have moved or been dropped.</span>`}
                </div>
                <div class="rule-actions">
                  <button class="icon-btn" disabled=${busy} onClick=${() => confirm(`Stop the weekly reminder for ${r.class_name}?`) && actions.deleteReminderRule(r)} aria-label="Remove"><${Icon} name="trash" /></button>
                </div>
              </div>`;
          })}`}

      </div>
    </${TileCard}>`}

    ${open === "recent" && html`<${TileCard} icon="clock" title="Recent activity" sub="Your last 40 classes and changes" onClose=${close}>
      <div class="plan-card">
        ${history.length === 0 && html`<div class="empty"><${EmptyMascot} kind="stretch" />No activity yet.</div>`}
        <ul class="list list-compact">
          ${history.map((r) => html`
            <li key=${r.id} onClick=${() => see(r.slot_id)} style=${{ "--fc": fmtInfo(r.cls.format).color }}>
              <div class="list-when"><b>${fDay.format(new Date(r.cls.starts_at))}</b><span>${time(r.cls.starts_at)}</span></div>
              <div class="list-main"><b>${r.cls.name}</b>${reqNote(r, reqLabel(r, r.cls, now)) && html`<span>${reqNote(r, reqLabel(r, r.cls, now))}</span>`}</div>
              <div class="list-status"><${Pill} status=${reqLabel(r, r.cls, now)} /></div>
            </li>`)}
        </ul>
      </div>
    </${TileCard}>`}`;
}

// ---------------------------------------------------------------------------
// Schedule changes

const CHANGE_TEXT = {
  removed: (c) => "Removed from the schedule",
  restored: () => "Back on the schedule",
  time: (c) => html`Time changed: <s>${c.old_value}</s> → <b>${c.new_value}</b>`,
  instructor: (c) => html`Instructor: <s>${c.old_value || "none"}</s> → <b>${c.new_value || "none"}</b>`,
  name: (c) => html`Renamed: <s>${c.old_value}</s> → <b>${c.new_value}</b>`,
  room: (c) => html`Room: <s>${c.old_value || "none"}</s> → <b>${c.new_value || "none"}</b>`,
};

function ChangesView({ data, onOpen }) {
  const [onlyMine, setOnlyMine] = useState(false);
  const affects = (ch) => {
    if (data.reqBySlot.has(ch.slot_id)) return true;
    const c = data.classBySlot.get(ch.slot_id);
    return !!c && data.ruleByKey.has(ruleKey(c.name, c.weekday, c.local_time));
  };
  const list = data.changes.filter((ch) => !onlyMine || affects(ch));
  return html`
    <section class="changes">
      <div class="section-head">
        <div>
          <h2>Schedule changes</h2>
          <p class="lede">Checked every hour. ${data.status?.last_sync_at ? `Last check ${ago(data.status.last_sync_at)}.` : ""}</p>
        </div>
        <button class="chip ${onlyMine ? "on" : ""}" onClick=${() => setOnlyMine(!onlyMine)}><${Icon} name="user" size=${13} />Only my classes</button>
      </div>
      ${list.length === 0 && html`<div class="empty"><${EmptyMascot} kind="calm" />No changes in the last 30 days.</div>`}
      <ul class="list changes-list">
        ${list.map((ch) => html`
          <li key=${ch.id} class="change-${ch.kind}" onClick=${() => data.classBySlot.has(ch.slot_id) && onOpen(ch.slot_id)}>
            <div class="list-when"><b>${ch.starts_at ? fDay.format(new Date(ch.starts_at)) : ""}</b><span>${ch.starts_at ? time(ch.starts_at) : ""}</span></div>
            <div class="list-main">
              <b>${ch.class_name}${affects(ch) && html` <span class="pill pill-info">Yours</span>`}${ch.sample && html` <span class="pill pill-muted">Sample</span>`}</b>
              <span>${CHANGE_TEXT[ch.kind]?.(ch)}</span>
            </div>
            <div class="list-status fine">${ago(ch.detected_at)}</div>
          </li>`)}
      </ul>
    </section>`;
}

// ---------------------------------------------------------------------------
// Class insights (admin): how full classes get, for whoever plans the schedule.

const pct = (x) => `${Math.round(x * 100)}%`;
const avg = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
const fillOf = (c) => Math.min(1, c.b / c.cap);
const fillTime = (m) => m <= 75 ? "within the first hour" : m < 1440 ? `in about ${Math.round(m / 60)} hours` : `in about ${(m / 1440).toFixed(1).replace(/\.0$/, "")} days`;
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

function summarize(list) {
  const booked = list.reduce((a, c) => a + c.b, 0);
  const withWl = list.filter((c) => c.wl > 0);
  return {
    n: list.length, fill: avg(list.map(fillOf)),
    full: list.filter((c) => c.b >= c.cap).length, wl: withWl.length, wlAvg: avg(withWl.map((c) => c.wl)),
    booked, cc: list.reduce((a, c) => a + (c.cc || 0), 0),
  };
}

function FillBar({ value, title }) {
  return html`<span class="fillbar" title=${title ?? pct(value) + " full"}><i style=${{ width: pct(value) }}></i></span>`;
}

function InsightsView({ backend, now }) {
  const [raw, setRaw] = useState(null);
  const [err, setErr] = useState(null);
  const [range, setRange] = useState(28);
  useEffect(() => { backend.adminInsights().then(setRaw).catch((e) => setErr(e.message)); }, []);
  if (err) return html`<section class="insights"><p class="fine">Couldn't load the numbers: ${err}</p></section>`;
  if (!raw) return html`<div class="loading"><div class="spinner"></div></div>`;

  const DAY = 86400e3, t = now.getTime();
  const all = raw.classes.filter((c) => c.cap > 0);
  const first = all.length ? new Date(all[0].d) : null;
  const inWin = (c, from, to) => { const d = new Date(c.d).getTime(); return d >= from && d < to; };
  const from = range ? t - range * DAY : 0;
  const win = all.filter((c) => inWin(c, from, t));
  const held = win.filter((c) => !c.x);
  const cancelled = win.length - held.length;
  const cur = summarize(held);
  // Compare with the period before, only when there's a full period of data for it.
  const prevList = range && first && first.getTime() <= t - 2 * range * DAY + 3 * DAY
    ? all.filter((c) => !c.x && inWin(c, t - 2 * range * DAY, from)) : null;
  const prev = prevList?.length ? summarize(prevList) : null;
  const weeks = first ? Math.max(1, Math.round((t - Math.max(from, first.getTime())) / (7 * DAY))) : 0;

  // Recurring classes: same name, day and time.
  const groups = new Map();
  for (const c of held) {
    const k = `${c.n.toLowerCase()}|${c.w}|${c.t}`;
    if (!groups.has(k)) groups.set(k, { name: c.n, w: c.w, t: c.t, f: c.f, room: c.r, list: [] });
    const g = groups.get(k); g.list.push(c); g.name = c.n; g.room = c.r;
  }
  const recurring = [...groups.values()].map((g) => ({
    ...g, n: g.list.length, fill: avg(g.list.map(fillOf)), full: g.list.filter((c) => c.b >= c.cap).length,
    wlAvg: avg(g.list.map((c) => c.wl)), ff: median(g.list.filter((c) => c.ff != null).map((c) => c.ff)),
  }));
  const minN = Math.min(2, Math.max(0, ...recurring.map((g) => g.n)));
  const steady = recurring.filter((g) => g.n >= minN);
  const top = [...steady].sort((a, b) => b.fill - a.fill || b.wlAvg - a.wlAvg).slice(0, 10);
  const low = [...steady].sort((a, b) => a.fill - b.fill || a.wlAvg - b.wlAvg).slice(0, 10);

  // Day-and-hour grid.
  const hours = [...new Set(held.map((c) => parseInt(c.t, 10)))].sort((a, b) => a - b);
  const cell = (w, h) => held.filter((c) => c.w === w && parseInt(c.t, 10) === h);
  const hourLabel = (h) => `${((h + 11) % 12) + 1}${h < 12 ? "a" : "p"}`;

  // By class type.
  const types = Object.entries(held.reduce((m, c) => ((m[c.f] ??= []).push(c), m), {}))
    .map(([f, list]) => ({ f, info: fmtInfo(Number(f)), ...summarize(list) }))
    .sort((a, b) => b.fill - a.fill);

  // How fast classes fill (only classes that opened after tracking began).
  const since = raw.tracking_since ? new Date(raw.tracking_since) : null;
  const tracked = since ? held.filter((c) => new Date(c.o) >= since) : [];
  const timed = tracked.filter((c) => c.ff != null);
  const buckets = [
    ["Within the first hour", timed.filter((c) => c.ff <= 75).length],
    ["Later that day", timed.filter((c) => c.ff > 75 && c.ff <= 1440).length],
    ["Within 2 days", timed.filter((c) => c.ff > 1440 && c.ff <= 2880).length],
    ["Longer", timed.filter((c) => c.ff > 2880).length],
    ["Never filled", tracked.filter((c) => c.ff == null && c.b < c.cap).length],
  ];
  const bucketMax = Math.max(1, ...buckets.map(([, n]) => n));
  const fastest = steady.filter((g) => g.ff != null).sort((a, b) => a.ff - b.ff).slice(0, 6);

  const delta = (a, b, unit = "pts") => {
    if (b == null) return "";
    const d = Math.round((a - b) * 100);
    return d === 0 ? ` · same as the ${range / 7} weeks before` : ` · ${d > 0 ? "up" : "down"} ${Math.abs(d)} ${unit} from the ${range / 7} weeks before`;
  };
  const tile = (label, value, note) => html`<div class="stat"><span class="stat-label">${label}</span><b class="stat-value">${value}</b><span class="stat-note">${note}</span></div>`;

  const download = () => {
    const head = ["Date", "Day", "Time", "Class", "Instructor", "Room", "Type", "Capacity", "Booked", "Waitlist", "Fill %", "Cancelled", "Minutes to fill", "ClassClaim members"];
    const esc = (v) => /[",\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? "");
    const rows = win.map((c) => [fYmd.format(new Date(c.d)), DAYS[c.w], hhmmLabel(c.t), c.n, c.i, c.r, fmtInfo(c.f).label, c.cap, c.b, c.wl,
      Math.round(fillOf(c) * 100), c.x ? "yes" : "", c.ff ?? "", c.cc ?? 0]);
    const blob = new Blob([[head, ...rows].map((r) => r.map(esc).join(",")).join("\r\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `monon-class-insights-${fYmd.format(now)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const groupRow = (g, note) => html`
    <li key=${g.name + g.w + g.t} style=${{ "--fc": fmtInfo(g.f).color }}>
      <div class="list-main"><b>${g.name}</b><span>${DAYS[g.w]}s · ${hhmmLabel(g.t)}${g.room ? ` · ${g.room}` : ""}</span></div>
      <div class="ins-num"><b>${pct(g.fill)}</b><${FillBar} value=${g.fill} /><span class="fine">${note(g)}</span></div>
    </li>`;

  return html`
    <section class="insights">
      <a class="back-link" href="#/requests">← Admin</a>
      <div class="section-head">
        <div>
          <h2>Class insights</h2>
          <p class="lede">How full the Monon Center's group fitness classes get. Counts come from the public class schedule, so they include everyone who signed up, not just ClassClaim members.</p>
        </div>
        <button class="btn btn-ghost btn-sm" onClick=${download} disabled=${!win.length}><${Icon} name="download" size=${14} />Spreadsheet</button>
      </div>

      <div class="seg-ctl" role="tablist">
        ${[[28, "4 weeks"], [84, "12 weeks"], [0, "All"]].map(([v, label]) => html`
          <button role="tab" aria-selected=${range === v} class=${range === v ? "on" : ""} onClick=${() => setRange(v)}>${label}</button>`)}
      </div>
      ${first && html`<p class="fine ins-basis">Based on ${weeks} week${weeks === 1 ? "" : "s"} of classes (${fDay.format(new Date(Math.max(from, first.getTime())))} to today).${weeks < 8 ? " Early numbers: rankings will settle as more weeks come in." : ""}</p>`}

      ${held.length === 0 ? html`<div class="empty">No classes have happened in this period yet.</div>` : html`
      <div class="stats">
        ${tile("Classes held", cur.n, cancelled ? `${cancelled} cancelled` : "none cancelled")}
        ${tile("Average fill", pct(cur.fill), `of each class's spots${delta(cur.fill, prev?.fill)}`)}
        ${tile("Full", pct(cur.full / cur.n), `${cur.full} classes reached capacity`)}
        ${tile("Had a waitlist", pct(cur.wl / cur.n), cur.wl ? `${cur.wlAvg.toFixed(1)} waiting on average` : "no waitlists")}
        ${tile("Booked through ClassClaim", cur.booked ? pct(cur.cc / cur.booked) : "0%", `${cur.cc} of ${cur.booked} booked spots`)}
      </div>

      <div class="ins-grid">
        <div>
          <h3 class="sub-head">Most in demand</h3>
          <p class="fine ins-sub">Full most often, with the longest waitlists. Candidates for a bigger room or another session.</p>
          <ul class="list list-compact ins-list">${top.map((g) => groupRow(g, (g) => `Full ${g.full} of ${g.n}${g.wlAvg >= 0.5 ? ` · ${g.wlAvg.toFixed(1)} waiting` : ""}`))}</ul>
        </div>
        <div>
          <h3 class="sub-head">Room to grow</h3>
          <p class="fine ins-sub">The most open spots. Candidates for a new time, a change, or a little promotion.</p>
          <ul class="list list-compact ins-list">${low.map((g) => groupRow(g, (g) => `${Math.round(avg(g.list.map((c) => c.cap - c.b)))} open spots on average`))}</ul>
        </div>
      </div>

      <h3 class="sub-head mt">By day and time</h3>
      <p class="fine ins-sub">Average fill for classes starting in each hour. The stronger the blue, the fuller; blank means no class.</p>
      <div class="heat-wrap">
        <table class="heat">
          <thead><tr><th></th>${hours.map((h) => html`<th>${hourLabel(h)}</th>`)}</tr></thead>
          <tbody>${WEEK_ORDER.map((w) => html`<tr><th>${SHORT_DAYS[w]}</th>${hours.map((h) => {
            const cs = cell(w, h);
            if (!cs.length) return html`<td></td>`;
            const v = avg(cs.map(fillOf)), p = Math.round(v * 100);
            return html`<td title=${`${DAYS[w]} ${hhmmLabel(String(h).padStart(2, "0") + ":00")} hour: ${cs.length} class${cs.length === 1 ? "" : "es"}, ${p}% full on average`}
              style=${{ background: `color-mix(in oklab, var(--accent) ${Math.max(8, p)}%, var(--surface-2))`, color: p >= 55 ? "var(--heat-ink, #fff)" : "var(--text-2)" }}>${p}</td>`;
          })}</tr>`)}</tbody>
        </table>
      </div>

      <div class="ins-grid mt">
        <div>
          <h3 class="sub-head">By class type</h3>
          <ul class="list list-compact ins-list">${types.map((x) => html`
            <li key=${x.f} style=${{ "--fc": x.info.color }}>
              <div class="list-main"><b>${x.info.label}</b><span>${x.n} classes · ${pct(x.full / x.n)} full</span></div>
              <div class="ins-num"><b>${pct(x.fill)}</b><${FillBar} value=${x.fill} /></div>
            </li>`)}</ul>
        </div>
        <div>
          <h3 class="sub-head">How fast classes fill</h3>
          ${timed.length + buckets[4][1] === 0 ? html`
            <p class="fine ins-sub">Tracking started ${since ? fDay.format(since) : "today"}. This fills in as classes that opened after that date take place. Times are checked hourly.</p>`
          : html`
            <p class="fine ins-sub">Time from booking opening until the class was full, for ${tracked.length} classes since ${fDay.format(since)}. Checked hourly.</p>
            <ul class="list list-compact ins-list">${buckets.map(([label, n]) => html`
              <li key=${label}><div class="list-main"><b>${label}</b></div>
                <div class="ins-num"><b>${n}</b><span class="fillbar"><i style=${{ width: pct(n / bucketMax) }}></i></span></div></li>`)}</ul>
            ${fastest.length > 0 && html`
              <p class="fine ins-sub mt-s">Fastest to fill</p>
              <ul class="list list-compact ins-list">${fastest.map((g) => html`
                <li key=${g.name + g.w + g.t} style=${{ "--fc": fmtInfo(g.f).color }}>
                  <div class="list-main"><b>${g.name}</b><span>${DAYS[g.w]}s · ${hhmmLabel(g.t)}</span></div>
                  <div class="ins-num"><span class="fine">Full ${fillTime(g.ff)}</span></div>
                </li>`)}</ul>`}`}
        </div>
      </div>`}
    </section>`;
}

// ---------------------------------------------------------------------------
// Requests (admin only) and inviting friends (everyone)

// The numbers worth showing the Monon Center: what ClassClaim books, and what it gives back.
// Admin home: one tile per area; each opens a card (a centered pop-up, or a bottom sheet on phones).
function Tile({ icon, label, title, sub, tone = "", more, foot, href, onClick, children }) {
  const inner = html`
    <span class="tile-icon" aria-hidden="true"><${Icon} name=${icon} size=${18} /></span>
    <span class="tile-body">
      <span class="tile-label">${label}</span>
      ${title && html`<span class="tile-title">${title}</span>`}
      ${children}
      ${sub && html`<span class="tile-sub">${sub}</span>`}
      ${foot && html`<span class="tile-foot">${foot}</span>`}
    </span>
    <span class="tile-end">${more && html`<span class="tile-more">${more}</span>`}<${Icon} name="chevR" size=${16} /></span>`;
  return href
    ? html`<a class="tile ${tone}" href=${href}>${inner}</a>`
    : html`<button class="tile ${tone}" onClick=${onClick} aria-haspopup="dialog">${inner}</button>`;
}

function TileCard({ icon, title, sub, tone = "", onClose, children }) {
  useModal(onClose);
  return html`
    <div class="scrim" onClick=${onClose}></div>
    <div class="dialog coach-dialog tile-card ${tone}" role="dialog" aria-modal="true" aria-label=${title}>
      <button class="icon-btn dialog-close" onClick=${onClose} aria-label="Close"><${Icon} name="close" /></button>
      <div class="coach-head">
        <span class="tile-icon big" aria-hidden="true"><${Icon} name=${icon} size=${20} /></span>
        <div><h2>${title}</h2>${sub && html`<span class="coach-date">${sub}</span>`}</div>
      </div>
      ${children}
    </div>`;
}

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

function AdminStats({ backend }) {
  const [s, setS] = useState(null);
  const [err, setErr] = useState(null);
  const [open, setOpen] = useState(false);
  useEffect(() => { backend.adminStats().then(setS).catch((e) => setErr(e.message)); }, []);
  if (err) return html`<p class="fine">Couldn't load the numbers: ${err}</p>`;
  if (!s) return null;
  const tile = (label, value, note) => html`<div class="stat"><span class="stat-label">${label}</span><b class="stat-value">${value}</b><span class="stat-note">${note}</span></div>`;
  const num = (v, l) => html`<span class="admin-num"><b>${v}</b><span>${l}</span></span>`;
  return html`
    <${Tile} icon="clock" label="Last 30 days" more="Details" onClick=${() => setOpen(true)}>
      <span class="admin-nums">${num(s.members, "members")}${num(s.booked_30, "booked")}${num(s.released_30, "given back")}</span>
    </${Tile}>
    ${open && html`<${TileCard} icon="clock" title="Last 30 days" sub="With all-time totals" onClose=${() => setOpen(false)}>
      <div class="stats tile-card-stats">
        ${tile("Members", s.members, `${s.members_30} joined`)}
        ${tile("Weekly AutoBook classes", s.weekly, `held by ${plural(s.weekly_people, "member")}`)}
        ${tile("Classes booked", s.booked_30, `${s.booked_all} all time`)}
        ${tile("Spots given back", s.released_30, `${s.released_link_30} from a reminder or email · ${s.released_all} all time`)}
        ${tile("Skipped before booking", s.skipped_30, `${s.skipped_all} all time`)}
        ${tile("Paused at check-in", s.paused_30, `${s.paused_all} all time`)}
      </div>
    </${TileCard}>`}`;
}

// Popular class limits: the share of spots auto-book can use, the per-member weekly limit,
// the limited classes and suggestions from fill-speed data.
function LimitsAdmin({ data, backend, run, busy }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState(null);
  const [open, setOpen] = useState(false);
  const load = () => backend.adminLimits().then(setD).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);
  if (err) return html`<p class="fine">Couldn't load popular class limits: ${err}</p>`;
  if (!d) return null;
  const go = (fn, text) => run(() => fn().then(load), text);
  const when = (x) => `${DAYS[x.w]}s · ${hhmmLabel(x.t)}`;
  const shares = [...new Set([25, 33, 40, 50, 60, 75, d.share])].sort((a, b) => a - b);
  const totals = [...new Set([10, 12, 15, 20, 25, 30, d.total_limit])].sort((a, b) => a - b);
  const freeCount = d.quotas.filter((x) => !x.counts).length;
  const chosen = d.quotas.filter((x) => x.o);
  const titled = (n) => data.classes.find((c) => c.name.trim().toLowerCase() === n)?.name ?? n;
  const perMember = [...new Set([2, 3, 4, 5, 6, 8, 10, d.weekly_limit])].sort((a, b) => a - b);
  return html`
    <${Tile} icon="bolt" label="Popular class limits" onClick=${() => setOpen(true)}
      title=${d.limited.length ? `${plural(d.limited.length, "class", "classes")} limited` : "No classes limited"}
      sub=${`${d.share}% of spots for AutoBook · ${d.weekly_limit} weekly per member`}
      tone=${d.suggested.length ? "warm" : ""}
      foot=${d.suggested.length > 0 && html`<span class="coach-tag warn">${d.suggested.length} suggested to limit</span>`}
      more=${d.suggested.length ? "Review" : "Manage"} />
    ${open && html`<${TileCard} icon="bolt" tone=${d.suggested.length ? "warm" : ""} title="Popular class limits" sub="Keeps fast-filling classes fair" onClose=${() => setOpen(false)}>
      <p class="lede">On these classes, only ${d.share}% of the spots can be booked by AutoBook (weekly and one-off together), so people who book by hand still have a fair shot. Other classes have no limit. When a class's weekly spots are taken, members can join a line and get the next one.</p>
      <ul class="list list-compact">
        <li>
          <div class="list-main"><b>Share of spots for AutoBook</b><span>On popular classes only. Lowering it never takes anyone's weekly class off AutoBook; it just stops new ones until there's room.</span></div>
          <select class="select-sm" disabled=${busy} value=${d.share}
            onChange=${(e) => go(() => backend.setPopularShare(Number(e.target.value)), `Popular classes now allow ${e.target.value}% of spots for AutoBook.`)}>
            ${shares.map((v) => html`<option value=${v}>${v}%</option>`)}
          </select>
        </li>
        <li>
          <div class="list-main"><b>Weekly AutoBook classes per member</b><span>For everyone except admins and trusted members. Classes that rarely fill don't count.</span></div>
          <select class="select-sm" disabled=${busy} value=${d.weekly_limit}
            onChange=${(e) => go(() => backend.setWeeklyLimit(Number(e.target.value)), `Members can now have ${e.target.value} weekly AutoBook classes.`)}>
            ${perMember.map((v) => html`<option value=${v}>${v}</option>`)}
          </select>
        </li>
        <li>
          <div class="list-main"><b>Most per member in all</b><span>Including classes that don't count.</span></div>
          <select class="select-sm" disabled=${busy} value=${d.total_limit}
            onChange=${(e) => go(() => backend.setTotalLimit(Number(e.target.value)), `Members can now have ${e.target.value} weekly AutoBook classes in all.`)}>
            ${totals.map((v) => html`<option value=${v}>${v}</option>`)}
          </select>
        </li>
      </ul>
      <h3 class="sub-head">Classes that don't count</h3>
      <p class="fine">${freeCount} of ${d.quotas.length} weekly classes don't count toward the limit, because they filled no more than once in the last 4 times they were held. Rechecked every Monday. Popular classes always count. To choose for a class yourself, open it on the schedule.</p>
      ${chosen.length > 0 && html`<ul class="list list-compact">
        ${chosen.map((x) => html`
          <li key=${x.n + x.w + x.t}>
            <div class="list-main"><b>${titled(x.n)}</b><span>${when(x)}</span><span class="fine">You chose: ${x.o === "free" ? "doesn't count" : "counts"}${x.o === "free" && x.counts ? " (but it's a popular class, so it counts)" : ""}</span></div>
            <button class="btn btn-ghost btn-sm" disabled=${busy} onClick=${() => go(() => backend.setClassQuota(x.n, x.w, x.t, "auto"), "Back to automatic.")}>Automatic</button>
          </li>`)}
      </ul>`}
      <h3 class="sub-head">Limited classes</h3>
      ${d.limited.length === 0 && html`<div class="empty">No classes are limited.</div>`}
      <ul class="list list-compact">
        ${d.limited.map((x) => html`
          <li key=${x.n + x.w + x.t}>
            <div class="list-main"><b>${x.n}</b><span>${when(x)}</span>
              <span class="fine">${x.room ? `${x.room.weekly} of ${x.room.cap} weekly spots taken${x.room.held ? ` · ${x.room.held} held for someone` : ""}` : ""}${x.line ? ` · ${x.line} in line` : ""}</span></div>
            <button class="btn btn-ghost btn-sm" disabled=${busy}
              onClick=${() => confirm(`Remove the limit on ${x.n} (${when(x)})?${x.line ? " The line for it will be cleared." : ""}`) && go(() => backend.setClassLimit(x.n, x.w, x.t, false), `${x.n} is no longer limited.`)}>Remove</button>
          </li>`)}
      </ul>
      <h3 class="sub-head">Suggested</h3>
      <p class="fine">Classes that filled within about an hour of booking opening at least half the times it was measured (last 6 weeks). You can also limit any class from its details.</p>
      ${d.suggested.length === 0 && html`<div class="empty">No other classes fill that fast yet. Suggestions appear as fill-speed data builds up.</div>`}
      <ul class="list list-compact">
        ${d.suggested.map((x) => html`
          <li key=${x.n + x.w + x.t}>
            <div class="list-main"><b>${x.n}</b><span>${when(x)} · ${x.cap} spots</span>
              <span class="fine">Filled within an hour ${x.fast} of ${x.measured} ${x.measured === 1 ? "time" : "times"} measured</span></div>
            <button class="btn btn-soft btn-sm" disabled=${busy} onClick=${() => go(() => backend.setClassLimit(x.n, x.w, x.t, true), `${x.n} is now limited.`)}>Limit</button>
          </li>`)}
      </ul>
    </${TileCard}>`}`;
}

// Admin: what the coach told each member today, and about what it costs this month.
function AdminCoach({ backend }) {
  const [c, setC] = useState(null);
  const [err, setErr] = useState(null);
  const [open, setOpen] = useState(false);
  useEffect(() => { backend.coachAdmin().then(setC).catch((e) => setErr(e.message)); }, []);
  if (err) return html`<p class="fine">Couldn't load the coach: ${err}</p>`;
  if (!c) return null;
  const withLine = c.members.filter((m) => m.line);
  const cost = "$" + c.month.cost.toFixed(2);
  return html`
    <${Tile} icon="sparkle" label="Coach today" more="Read" onClick=${() => setOpen(true)}
      title=${`${plural(withLine.length, "note")} written today`}
      sub=${`About ${cost} so far this month`} />
    ${open && html`<${TileCard} icon="sparkle" title="Coach today" sub=${`About ${cost} this month · ${plural(c.month.runs, "line")} written`} onClose=${() => setOpen(false)}>
      ${withLine.length === 0 && html`<div class="empty">No notes yet today.</div>`}
      <ul class="list coach-admin">
        ${withLine.map((m) => html`<li key=${m.name}><div class="list-main">
          <b>${m.name}</b>
          <span class="coach-admin-line">${m.line}${m.more ? " " + m.more : ""}</span>
          ${m.heads_up && html`<span class="fine">Heads-up: ${m.heads_up}</span>`}
          ${m.suggestion && html`<span class="fine">Suggestion: ${m.suggestion}</span>`}
          <span class="fine">Written ${ago(m.generated_at)}</span></div></li>`)}
      </ul>
    </${TileCard}>`}`;
}

// Less-used switches and the test sends.
function AdminTools({ backend, settings, run, busy }) {
  const [open, setOpen] = useState(false);
  const live = backend.mode !== "demo";
  const coachOn = settings?.coach_enabled !== false;
  return html`
    <${Tile} icon="tool" label="Tools and tests" more="Open" onClick=${() => setOpen(true)}
      title="Switches and test sends"
      sub=${`Coach ${coachOn ? "on" : "off"} · Support item ${settings?.show_support ? "showing" : "hidden"}`} />
    ${open && html`<${TileCard} icon="tool" title="Tools and tests" sub="Test sends go only to you" onClose=${() => setOpen(false)}>
      <ul class="list list-compact">
          <li>
            <div class="list-main"><b>Show "Support ClassClaim"</b><span>Adds the Venmo support item to everyone's account menu.</span></div>
            <label class="switch"><input type="checkbox" checked=${!!settings?.show_support} disabled=${busy}
              onChange=${(e) => run(() => backend.setShowSupport(e.target.checked), e.target.checked ? "Support item is now showing." : "Support item hidden.")} /><span></span></label>
          </li>
          <li>
            <div class="list-main"><b>AI coach</b><span>Gives each member a short personal note a day on My classes and in the morning email, written by Claude Haiku from their classes. Costs a few cents a month.</span></div>
            <label class="switch"><input type="checkbox" checked=${settings?.coach_enabled !== false} disabled=${busy}
              onChange=${(e) => run(() => backend.setCoachEnabled(e.target.checked), e.target.checked ? "The coach is on." : "The coach is off.")} /><span></span></label>
          </li>
          <li>
            <div class="list-main"><b>Test notification</b><span>Sends a sample 30-minute reminder for your next class to each device you turned notifications on for.</span></div>
            <div class="request-actions">
              <button class="btn btn-ghost btn-sm" disabled=${busy || !live} onClick=${() => run(() => backend.pushTest(), (r) => r.sample ? `Sample reminder for ${r.sample} sent.` : "Test notification sent.")}>Send</button>
            </div>
          </li>
          <li>
            <div class="list-main"><b>Test streak saver</b><span>On Saturdays at 7 AM, members one class short of keeping a streak of 2+ weeks get one notification naming a class with room that day. This sends you a sample now.</span></div>
            <div class="request-actions">
              <button class="btn btn-ghost btn-sm" disabled=${busy || !live} onClick=${() => run(() => backend.streakTest(), (r) => r.sent ? `Sample sent, using ${r.class}.` : "No device took it. Turn on notifications first.")}>Send</button>
            </div>
          </li>
          <li>
            <div class="list-main"><b>Test "booking is open" reminder</b><span>Sends you the reminder for the next class to open: a notification, or an email if no device takes it.</span></div>
            <div class="request-actions">
              <button class="btn btn-ghost btn-sm" disabled=${busy || !live} onClick=${() => run(() => backend.openReminderTest(), (r) => `Test reminder for ${r.class} sent by ${r.via}.`)}>Send</button>
            </div>
          </li>
          ${CFG.emailNotices && html`<li class="stack">
            <div class="list-main"><b>Test emails</b><span>Send yourself today's morning or tomorrow's evening summary, or the monthly check-in, now.</span></div>
            <div class="request-actions">
              <button class="btn btn-ghost btn-sm" disabled=${busy || !live} onClick=${() => run(() => backend.sendTestDigest("morning"), (r) => `Morning test sent to ${r.to}.`)}>Morning</button>
              <button class="btn btn-ghost btn-sm" disabled=${busy || !live} onClick=${() => run(() => backend.sendTestDigest("evening"), (r) => `Evening test sent to ${r.to}.`)}>Evening</button>
              <button class="btn btn-ghost btn-sm" disabled=${busy || !live} onClick=${() => run(() => backend.sendTestDigest("checkin"), (r) => `Check-in test sent to ${r.to}.`)}>Check-in</button>
            </div>
          </li>`}
        </ul>
    </${TileCard}>`}`;
}

function RequestsView({ data, backend, toast, onChange, settings, run, busy }) {
  const [list, setList] = useState(null);
  const [members, setMembers] = useState([]);
  const [busyId, setBusyId] = useState(null);
  const [open, setOpen] = useState(null); // "approvals" | "members"
  const reload = () => Promise.all([backend.listAccessRequests(), backend.listMembers()])
    .then(([r, m]) => { setList(r); setMembers(m); onChange?.(); })
    .catch((e) => toast(e.message, "bad"));
  useEffect(() => { reload(); }, []);

  const decide = async (r, approve) => {
    if (!approve && !confirm(`Reject ${r.full_name || r.email}?`)) return;
    setBusyId(r.id);
    try {
      await backend.decideRequest(r.id, approve);
      toast(approve ? `Approved. ${r.full_name || r.email} has been emailed a sign-in link.` : "Request rejected.", "good");
      await reload();
    } catch (e) { toast(e.message, "bad"); } finally { setBusyId(null); }
  };

  if (!list) return html`<div class="loading"><div class="spinner"></div></div>`;
  const pending = list.filter((r) => r.status === "pending");
  const decided = list.filter((r) => r.status !== "pending" && r.decided_by).slice(0, 15);
  const names = pending.slice(0, 3).map((r) => r.full_name || r.email).join(", ") + (pending.length > 3 ? `, and ${pending.length - 3} more` : "");
  const trusted = members.filter((m) => m.trusted && !m.is_admin).length;
  const approval = settings?.require_approval !== false;
  const approveAll = async () => {
    if (!confirm(`Let all ${pending.length} in? Each gets a sign-in email.`)) return;
    setBusyId("all");
    let n = 0;
    try { for (const r of pending) { await backend.decideRequest(r.id, true); n++; } toast(`${plural(n, "person", "people")} let in and emailed a sign-in link.`, "good"); }
    catch (e) { toast(`${n} let in, then: ${e.message}`, "bad"); }
    finally { setBusyId(null); await reload(); }
  };
  const remove = async (m) => {
    const who = m.full_name || m.email;
    if (!confirm(`Remove ${who}?\n\nTheir account, AutoBook classes and settings are deleted, and they can't rejoin unless you approve them again. Spots already booked on the Monon schedule stay booked.`)) return;
    setBusyId(m.id);
    try { await backend.removeMember(m.id); toast(`${who} was removed.`, "good"); await reload(); }
    catch (e) { toast(e.message, "bad"); } finally { setBusyId(null); }
  };
  const inviter = (r) => { const m = r.invited_by && members.find((x) => x.id === r.invited_by); return m ? m.full_name || m.email : null; };
  const close = () => setOpen(null);
  return html`
    <section class="admin admin-home">
      <${Tile} icon="userPlus" tone=${pending.length ? "warm" : ""} label=${approval ? "Waiting for approval" : "New members"} more=${pending.length ? "Review" : approval ? "History" : "Settings"} onClick=${() => setOpen("approvals")}
        title=${pending.length ? `${plural(pending.length, "person", "people")} waiting` : approval ? "No one waiting" : "Approval is off"}
        sub=${pending.length ? names : !approval ? "Anyone on the Monon schedule joins right away" : decided.length ? "See who was recently approved or rejected" : "New requests show up here"} />
      <ul class="list list-compact admin-pause">
          <li class=${settings?.booking_paused ? "is-alert" : ""}>
            <div class="list-main"><b>Pause all booking</b><span>Emergency stop: ClassClaim stops contacting the class site (no booking, syncing or cancelling) and members see a notice. Scheduled classes wait until you turn it back off.</span></div>
            <label class="switch"><input type="checkbox" checked=${!!settings?.booking_paused} disabled=${busy}
              onChange=${(e) => (!e.target.checked || confirm("Pause all booking for everyone?")) ? run(() => backend.setBookingPaused(e.target.checked), e.target.checked ? "All booking is paused." : "Booking is back on.") : (e.target.checked = false)} /><span></span></label>
          </li>
        </ul>
      <div class="tile-grid">
        <${Tile} icon="chart" label="Class insights" more="Open" href="#/insights"
          title="How full classes get" sub="The most and least popular classes and the busiest times" />
        <${AdminStats} backend=${backend} />
        <${LimitsAdmin} data=${data} backend=${backend} run=${run} busy=${busy} />
        ${settings?.coach_enabled !== false && html`<${AdminCoach} backend=${backend} />`}
        <${Tile} icon="user" label="Members" more="Manage" onClick=${() => setOpen("members")}
          title=${plural(members.length, "member")} sub=${trusted ? `${trusted} trusted (skip the monthly check-in)` : "Mark trusted members here"} />
        <${AdminTools} backend=${backend} settings=${settings} run=${run} busy=${busy} />
      </div>

      ${open === "approvals" && html`<${TileCard} icon="userPlus" tone=${pending.length ? "warm" : ""} title=${approval ? "Waiting for approval" : "New members"} sub=${pending.length ? plural(pending.length, "person", "people") + " waiting" : approval ? "No one waiting" : "Approval is off"} onClose=${close}>
        <ul class="list list-compact admin-pause">
          <li>
            <div class="list-main"><b>Require approval</b><span>${approval
              ? "On: new people are checked against the Monon class site, then wait here until you approve them."
              : "Off: anyone found on the Monon class site gets an account and a sign-in code right away. People you rejected or removed stay blocked. You get a notification when someone joins."}</span></div>
            <label class="switch"><input type="checkbox" checked=${approval} disabled=${busy}
              onChange=${(e) => run(() => backend.setRequireApproval(e.target.checked), e.target.checked ? "New members will need your approval." : "Approval is off. New members join right away.")} /><span></span></label>
          </li>
        </ul>
        ${approval
          ? html`<p class="lede">These people entered their email and were found on the Monon class site. Approving emails them a sign-in link.</p>`
          : pending.length > 0 && html`<p class="lede">These people asked to join while approval was on. They'll get in automatically the next time they enter their email, or you can let them in now.</p>
            <button class="btn btn-primary btn-block" disabled=${!!busyId} onClick=${approveAll}><${Icon} name="check" size=${14} />Let all ${pending.length} in now</button>`}
          ${pending.length === 0 && approval && html`<div class="empty">No one is waiting right now.</div>`}
          <ul class="list">
            ${pending.map((r) => html`
              <li key=${r.id} class="request">
                <div class="avatar">${(r.full_name || r.email)[0].toUpperCase()}</div>
                <div class="list-main"><b>${r.full_name || "Name not found"}</b><span>${r.email}</span>${r.supersaas_login && html`<span>Monon username: ${r.supersaas_login}</span>`}<span class="fine">Asked ${ago(r.created_at)}${inviter(r) ? ` · invited by ${inviter(r)}` : ""}</span></div>
                <div class="request-actions">
                  <button class="btn btn-primary btn-sm" disabled=${busyId === r.id} onClick=${() => decide(r, true)}><${Icon} name="check" size=${14} />Approve</button>
                  <button class="btn btn-ghost btn-sm" disabled=${busyId === r.id} onClick=${() => decide(r, false)}>Reject</button>
                </div>
              </li>`)}
          </ul>
          ${decided.length > 0 && html`
            <h3 class="sub-head">Recently decided</h3>
            <ul class="list list-compact">
              ${decided.map((r) => html`
                <li key=${r.id}>
                  <div class="list-main"><b>${r.full_name || r.email}</b><span>${r.email}</span></div>
                  <div class="list-status">
                    <span class="pill ${r.status === "approved" ? "pill-good" : "pill-muted"}">${r.status === "approved" ? "Approved" : "Rejected"}</span>
                    ${r.status === "rejected" && html`<button class="btn btn-ghost btn-sm" disabled=${busyId === r.id} onClick=${() => decide(r, true)}>Approve anyway</button>`}
                  </div>
                </li>`)}
            </ul>`}
      </${TileCard}>`}
      ${open === "members" && html`<${TileCard} icon="user" title="Members" sub=${plural(members.length, "member")} onClose=${close}>
          <ul class="list list-compact">
            ${members.map((m) => html`
              <li key=${m.id} class="member-row">
                <div class="avatar">${(m.full_name || m.email)[0].toUpperCase()}</div>
                <div class="list-main"><b>${m.full_name || "Not linked yet"}${m.is_admin && html` <span class="pill pill-info">Admin</span>`}</b><span>${m.email}</span>${m.supersaas_login && html`<span>Monon username: ${m.supersaas_login}</span>`}</div>
                <div class="list-status fine">${m.linked_at ? `active ${ago(m.linked_at)}` : "hasn't signed in yet"}</div>
                ${!m.is_admin && html`<label class="trusted-toggle" title="Trusted members skip the monthly check-in">Trusted
                  <span class="switch sm"><input type="checkbox" checked=${!!m.trusted} disabled=${busy}
                    onChange=${(e) => run(() => backend.setTrusted(m.id, e.target.checked).then(reload), e.target.checked ? `${m.full_name || m.email} won't need monthly check-ins.` : `${m.full_name || m.email} will do monthly check-ins again.`)} /><span></span></span></label>`}
                ${!m.is_admin && html`<button class="btn btn-ghost btn-sm member-remove" disabled=${busyId === m.id} onClick=${() => remove(m)}>Remove</button>`}
              </li>`)}
          </ul>
        </${TileCard}>`}
    </section>`;
}

const SITE = location.origin + location.pathname;
function InviteView({ data, toast }) {
  const [email, setEmail] = useState("");
  const me = data.profile.full_name?.split(" ")[0] || "A friend";
  const subject = `${me} invited you to ClassClaim`;
  const approval = data.settings?.require_approval !== false;
  const link = data.profile.invite_code ? `${SITE}?invite=${data.profile.invite_code}` : SITE;
  const body = `Hi! I've been using ClassClaim to book Monon Community Center fitness classes automatically, the moment booking opens.\n\n` +
    `To join, go to ${link} and enter the same email you use to sign up for Monon classes. ${approval ? "Once you're approved you'll get a sign-in link by email." : "You'll get a sign-in code by email right away."}\n\n` +
    `You can also try the demo while you wait.`;
  const stage = useRef(null);
  const [five, setFive] = useState(0);
  const highFive = () => {
    let first = false;
    try { first = !localStorage.getItem("cc.mascotFive"); localStorage.setItem("cc.mascotFive", "1"); } catch { /* private mode */ }
    if (mascotOK() && (first || mascotTurn("invite", 0.5, 2))) setFive((n) => n + 1);
  };
  useMascot(stage, five, (m, el) => m.cameo(el, "highfive"), 250);
  const joined = [...(data.invitees ?? [])].reverse();
  const mailto = (to) => `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  const share = async () => {
    highFive();
    if (navigator.share) {
      try { await navigator.share({ title: "ClassClaim", text: body }); } catch { /* closed */ }
    } else {
      await navigator.clipboard.writeText(`${body}\n`);
      toast("Invite message copied. Paste it into a text or chat.", "good");
    }
  };
  return html`
    <section class="invite">
      <h2>Invite a friend</h2>
      <p class="lede">Send them to <b>${SITE.replace(/^https?:\/\//, "").replace(/\/$/, "")}</b>. They enter the email they use for Monon classes${approval ? ", and once approved they get a sign-in link" : " and get a sign-in code by email right away"}.</p>
      <div class="mascot-stage" ref=${stage}></div>
      <form class="form" onSubmit=${(e) => { e.preventDefault(); highFive(); location.href = mailto(email.trim()); }}>
        <label>Their email
          <input type="email" required placeholder="friend@example.com" value=${email} onInput=${(e) => setEmail(e.target.value)} /></label>
        <button class="btn btn-primary"><${Icon} name="bell" />Send invite email</button>
        <p class="fine">Opens your email app with the invite ready to send.</p>
      </form>
      <div class="or"><span>or</span></div>
      <button class="btn btn-soft btn-block" onClick=${share}><${Icon} name="copy" />Share by text or chat</button>
      ${joined.length > 0 && html`
        <h3 class="sub-head">Friends who joined</h3>
        <ul class="list list-compact invitees">
          ${joined.map((f, i) => html`<li key=${i}><div class="avatar">${(f.name || "F")[0].toUpperCase()}</div>
            <div class="list-main"><b>${f.name || "A friend"}</b><span>Joined ${ago(f.joined)}</span></div></li>`)}
        </ul>`}
      <p class="fine">Your invite links are personal, so when a friend joins from one, you'll see it here.</p>
    </section>`;
}

// ---------------------------------------------------------------------------
// Buttons in emails land here: confirm first (mail apps sometimes open links on their own).

function EmailAction({ backend, token, signedIn }) {
  const [state, setState] = useState({ step: "loading" });
  useEffect(() => {
    backend.emailPeek(token).then((info) => setState({ step: "confirm", info }))
      .catch((e) => setState({ step: "error", message: e.message }));
  }, [token]);
  const confirmIt = async () => {
    setState((s) => ({ ...s, step: "busy" }));
    try { const r = await backend.emailApply(token); setState((s) => ({ ...s, step: "done", result: r })); }
    catch (e) { setState((s) => ({ ...s, step: "confirm", error: e.message })); }
  };
  const home = html`<a class="btn btn-ghost btn-block" href=${location.pathname + "#/schedule"}>${signedIn ? "Back to ClassClaim" : "Open ClassClaim"}</a>`;
  const i = state.info;
  // What the "working on it" pop-up says while the button's action goes through.
  const working = !i ? "" : i.action === "book" ? (i.full ? "Joining the waitlist…" : i.open ? "Booking your spot…" : "Setting up AutoBook…")
    : ["confirm", "stop", "stop_morning", "stop_confirm"].includes(i.action) ? "One moment…"
    : i.status === "scheduled" ? "Skipping this class…" : i.status === "waitlisted" ? "Leaving the waitlist…" : "Giving up your spot…";
  let body;
  if (state.step === "loading") body = html`<div class="loading" style="min-height:120px"><div class="spinner"></div></div>`;
  else if (state.step === "error") body = html`<h1>Link not available</h1><p>${state.message}</p>${home}`;
  else if (state.step === "done" && i.action === "confirm") {
    const n = state.result?.count ?? i.rules.length;
    body = html`<div class="auth-icon good"><${Icon} name="check" size=${26} /></div><h1>${n === 1 ? "Kept" : "All kept"}</h1>
      <p>ClassClaim will keep ${n === 1 ? "this class" : `your ${n} weekly classes`} on AutoBook. Thanks for checking in! See you at next month's check-in.</p>${home}`;
  } else if (state.step === "done" && i.action === "stop_confirm") {
    body = html`<div class="auth-icon good"><${Icon} name="check" size=${26} /></div><h1>Emails stopped</h1>
      <p>You won't get check-in emails anymore. Your weekly classes still need confirming each month: open ClassClaim between the 1st and the 5th and tap <b>Keep all</b>, or they'll pause.</p>${home}`;
  } else if (i.action === "confirm") {
    const n = i.rules.length;
    body = !n ? html`<h1>Nothing to confirm</h1><p>${i.single ? "That weekly class was removed or turned off." : "You don't have any weekly classes right now."}</p>${home}`
      : html`<h1>${n === 1 ? "Keep this weekly class?" : `Keep your ${n} weekly classes?`}</h1>
      <ul class="confirm-list">${i.rules.map((r) => html`<li><b>${r.name}</b><span>${r.when}${r.lapsed ? " · paused" : ""}</span></li>`)}</ul>
      <p>ClassClaim will keep booking ${n === 1 ? "it" : "them"} every week the moment booking opens${i.rules.some((r) => r.lapsed) ? ", and paused ones start again" : ""}.</p>
      ${state.error && html`<div class="form-error">${state.error}</div>`}
      <button class="btn btn-primary btn-block" disabled=${state.step === "busy"} onClick=${confirmIt}>${state.step === "busy" ? "One moment…" : n === 1 ? "Keep it" : "Keep all"}</button>
      ${home}`;
  } else if (state.step === "done" && i.action === "book") {
    const st = state.result?.status;
    body = html`<div class="auth-icon ${st === "failed" ? "" : "good"}"><${Icon} name=${st === "failed" ? "alert" : "check"} size=${26} /></div>
      <h1>${st === "booked" ? "You're booked!" : st === "waitlisted" ? "You're on the waitlist" : st === "scheduled" ? "It'll be booked at the open" : st === "in_progress" ? "Booking now…" : "Couldn't book it"}</h1>
      <p><b>${i.name}</b><br />${i.when}</p>
      ${st === "scheduled" && html`<p>Booking hadn't quite opened yet, so ClassClaim will grab your spot the moment it does.</p>`}
      ${st === "failed" && state.result?.message && html`<p>${state.result.message}</p>`}
      ${home}`;
  } else if (i.action === "book") {
    const mine = ["booked", "waitlisted", "scheduled", "in_progress"].includes(i.status);
    body = html`<h1>${mine ? "You're all set" : i.full ? "Join the waitlist?" : "Book this class?"}</h1>
      <p><b>${i.name}</b><br />${i.when}${i.instructor ? html` · ${i.instructor}` : ""}${i.room ? html` · ${i.room}` : ""}</p>
      ${mine ? html`<p>${i.status === "booked" ? "You're already booked for this class." : i.status === "waitlisted" ? "You're already on the waitlist." : "ClassClaim is already set to book this for you."}</p>` : html`
        <p>${i.full ? "It's full right now. This puts you on the waitlist." : i.open ? "Booking is open now." : "Booking opens in a moment. Tap now and ClassClaim books it right at the open."}</p>
        ${state.error && html`<div class="form-error">${state.error}</div>`}
        <button class="btn btn-primary btn-block" disabled=${state.step === "busy"} onClick=${confirmIt}>
          ${state.step === "busy" ? "Booking…" : i.full ? "Join the waitlist" : "Book now"}</button>`}
      ${home}`;
  } else if (i.action === "stop_confirm") {
    body = html`<h1>Stop check-in emails?</h1>
      <p>${i.already ? "Check-in emails are already off for " : "This turns off the monthly check-in emails for "}<b>${i.email}</b>.</p>
      <p>Your weekly classes will still need confirming each month in the app, or they'll pause.</p>
      ${state.error && html`<div class="form-error">${state.error}</div>`}
      ${!i.already && html`<button class="btn btn-primary btn-block" disabled=${state.step === "busy"} onClick=${confirmIt}>${state.step === "busy" ? "One moment…" : "Stop emails"}</button>`}
      ${home}`;
  } else if (state.step === "done") {
    body = i.action === "stop" || i.action === "stop_morning"
      ? html`<div class="auth-icon good"><${Icon} name="check" size=${26} /></div><h1>Emails stopped</h1>
          <p>You won't get the ${i.action === "stop" ? "evening" : "morning"} summary anymore. You can turn it back on any time from the menu in ClassClaim.</p>${home}`
      : html`<div class="auth-icon good"><${Icon} name="check" size=${26} /></div>
          <h1>${state.result?.status === "skipped" ? "Skipped" : i.status === "waitlisted" ? "You're off the waitlist" : "You're unbooked"}</h1>
          <p>${state.result?.status === "skipped" ? html`ClassClaim won't book <b>${i.name}</b> on ${i.when}.`
            : i.status === "waitlisted" ? html`You've left the waitlist for <b>${i.name}</b> on ${i.when}.`
            : html`You're no longer signed up for <b>${i.name}</b> on ${i.when}. Thanks for freeing up the spot!`}</p>${home}`;
  } else if (i.action === "stop" || i.action === "stop_morning") {
    const which = i.action === "stop" ? "evening" : "morning";
    body = html`<h1>Stop ${which} emails?</h1>
      <p>${i.already ? `The ${which} summary is already off for ` : `This turns off the ${which} summary for `}<b>${i.email}</b>.</p>
      ${state.error && html`<div class="form-error">${state.error}</div>`}
      ${!i.already && html`<button class="btn btn-primary btn-block" disabled=${state.step === "busy"} onClick=${confirmIt}>${state.step === "busy" ? "One moment…" : "Stop emails"}</button>`}
      ${home}`;
  } else {
    const auto = i.status === "scheduled";
    const gone = !["booked", "waitlisted", "scheduled", "in_progress"].includes(i.status);
    body = html`<h1>${auto ? "Skip this class?" : "Can't make it?"}</h1>
      <p><b>${i.name}</b><br />${i.when}${i.instructor ? html` · ${i.instructor}` : ""}</p>
      ${gone ? html`<p>You're not signed up for this class anymore.</p>` : html`
        <p>${auto ? "ClassClaim won't try to book it." : i.status === "waitlisted" ? "This takes you off the waitlist." : "This gives up your spot so someone else can have it."}</p>
        ${state.error && html`<div class="form-error">${state.error}</div>`}
        <button class="btn btn-danger btn-block" disabled=${state.step === "busy"} onClick=${confirmIt}>
          ${state.step === "busy" ? "One moment…" : auto ? "Skip it" : i.status === "waitlisted" ? "Leave the waitlist" : "Unbook me"}</button>`}
      ${home}`;
  }
  return html`<div class="auth"><div class="auth-card">
    <div class="brand brand-lg"><span class="logo">${logo}</span>${CFG.appName || "ClassClaim"}</div>${body}</div></div>
    <${Working} label=${state.step === "busy" ? working : ""} />`;
}

// ---------------------------------------------------------------------------
// How it works & privacy: public, for members, newcomers and Monon staff alike.

// The way out of the guide and privacy pages. For visitors it stays on screen, so however far they've
// read, the next step (the email box on the welcome screen) is one tap away.
const PageExit = ({ signedIn }) => signedIn
  ? html`<a class="btn btn-ghost btn-block" href="#/schedule">Back to ClassClaim</a>`
  : html`<div class="page-start"><a class="btn btn-primary btn-block" href="#/">Start with your email</a></div>`;

function AboutPage({ signedIn }) {
  const limit = CFG.weeklyLimit || 4;
  const approval = useApproval();
  return html`<div class="auth about"><div class="auth-card about-card">
    <div class="brand brand-lg"><span class="logo">${logo}</span>${CFG.appName || "ClassClaim"}</div>
    <h1>How it works & privacy</h1>
    <div class="guide-links"><a href="#/about/members"><${Icon} name="user" size=${15} />Guide for members</a><a href="#/about/admins"><${Icon} name="chart" size=${15} />Guide for administrators</a></div>
    <p>ClassClaim is a free, independent helper for Monon Community Center group fitness members. It books the classes you choose the moment booking opens, so you don't have to be at your phone at that exact minute.</p>

    <h2>How it works</h2>
    <ol>
      <li>You sign in with the same email you use on the Monon class schedule. ${approval ? "ClassClaim is invite-only, and each new member is approved by hand." : "Anyone with a Monon class account can join."}</li>
      <li>You pick classes, either once or every week.</li>
      <li>When booking opens, ClassClaim signs in to the official schedule with your email, just as you would, and books your spot. If a class is full, it joins the waitlist only if you allowed it.</li>
      <li>It checks the official schedule once an hour for new classes and changes, and tells you if one of yours moves or is cancelled.</li>
    </ol>

    <h2>Fair use</h2>
    <ul>
      <li><b>A limit per person:</b> up to ${limit} weekly AutoBook classes. Classes that rarely fill (no more than once in the last 4 times they were held) don't count, since nobody misses out, up to ${CFG.totalLimit || 15} in all.</li>
      <li><b>A limit on popular classes:</b> on classes that fill within about an hour of booking opening, only part of the spots (half, to start) can be booked by AutoBook. The rest are left for people who book by hand.</li>
      <li><b>Monthly check-in:</b> on the 1st, members confirm the weekly classes they still want. Anything not confirmed by the 5th is paused, so spots aren't held for people who stopped coming.</li>
      <li><b>Easy to give a spot back:</b> a reminder 30 minutes before class (and the evening before, by email) has a "Can't make it" button that unbooks you so someone else can have the spot.</li>
      <li><b>No special access:</b> ClassClaim books through the same public schedule everyone uses, and follows its rules and limits.</li>
      <li><b>An off switch:</b> the person who runs ClassClaim can pause all booking instantly, for example if the Monon Center asks.</li>
    </ul>

    <h2>Privacy</h2>
    <ul>
      <li><b>What's stored:</b> your email, your name as it appears on the class schedule, the classes you picked and booked, your email and notification settings, and the addresses your devices give for notifications.</li>
      <li><b>What isn't:</b> no passwords (the class schedule signs in by email only), no payment details, no ads or tracking.</li>
      <li><b>Never sold or shared.</b> Data is stored with Supabase and emails are sent through Resend, only to run ClassClaim.</li>
      <li><b>The coach:</b> the tips on My classes are written by Anthropic's Claude AI. To write them, ClassClaim sends it your first name, the goals you picked, and your recent and upcoming classes, never your email. Anthropic doesn't use this to train its models.</li>
      <li><b>Leaving:</b> ask${CFG.contactEmail ? html` at <a href=${"mailto:" + CFG.contactEmail}>${CFG.contactEmail}</a>` : " the person who runs ClassClaim"} and your account and data are deleted.</li>
    </ul>

    <h2>Who runs it</h2>
    <p>ClassClaim is run independently by a Monon Center member${CFG.contactEmail ? html`. Questions or concerns: <a href=${"mailto:" + CFG.contactEmail}>${CFG.contactEmail}</a>` : ""}.</p>
    <p class="fine">${DISCLAIMER}</p>
    <${PageExit} signedIn=${signedIn} />
  </div></div>`;
}

// About: from the account menu, a choice of two guides. Both are pages anyone can open,
// signed in or not: #/about/members and #/about/admins. The same content as the printed guides.
const guideChoice = (hash, icon, title, text, onClick) => html`
  <a class="about-choice" href=${hash} onClick=${onClick}>
    <span class="about-choice-icon"><${Icon} name=${icon} size=${20} /></span>
    <span><b>${title}</b><span>${text}</span></span>
    <${Icon} name="chevR" size=${18} />
  </a>`;

function AboutDialog({ onClose }) {
  useModal(onClose);
  // Close first (that steps back past the dialog's history entry), then go to the page.
  const open = (e, hash) => {
    e.preventDefault();
    if (history.state?.ccModal) addEventListener("popstate", () => { location.hash = hash; }, { once: true });
    else setTimeout(() => { location.hash = hash; });
    onClose();
  };
  const choice = (hash, icon, title, text) => guideChoice(hash, icon, title, text, (e) => open(e, hash));
  return html`
    <div class="scrim" onClick=${onClose}></div>
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="about-title">
      <button class="icon-btn dialog-close" onClick=${onClose} aria-label="Close"><${Icon} name="close" /></button>
      <div class="auth-icon">${logo}</div>
      <h2 id="about-title">About ClassClaim</h2>
      <p>A short guide to what ClassClaim does and how it works. Pick the one that fits you.</p>
      <div class="about-choices">
        ${choice("#/about/members", "user", "For Monon Center members", "Booking, reminders, your coach and badges")}
        ${choice("#/about/admins", "chart", "For Monon Center administrators", "Fair-use guardrails, admin tools and class insights")}
      </div>
      <p class="fine center"><a href="#/about" onClick=${(e) => open(e, "#/about")}>Privacy details</a></p>
    </div>`;
}

const GUIDE_COLORS = { green: "#2f9e5b", red: "#e5484d", purple: "#8e4ec6", yellow: "#d4a72c", blue: "var(--accent)", teal: "#1f8a8a" };
const gCard = (color, title, text) => html`<div class="guide-card" style=${{ "--gc": GUIDE_COLORS[color] }}><h3>${title}</h3><p>${text}</p></div>`;
// Screenshots from the demo (web/guide/, made by "ClassClaim materials/source/shots.mjs"), light and dark.
const SHOT_H = { schedule: 720, class: 844, weekly: 600, coach: 330, badges: 700, "admin-stats": 640, "admin-limits": 620, "admin-coach": 460, insights: 760 };
const gShot = (id, caption) => html`<figure class="shot">
  <img class="light" src=${"guide/" + id + "-light.webp"} alt=${caption} loading="lazy" width="390" height=${SHOT_H[id]} />
  <img class="dark" src=${"guide/" + id + "-dark.webp"} alt=${caption} loading="lazy" width="390" height=${SHOT_H[id]} />
  <figcaption>${caption}</figcaption></figure>`;
const gShots = (...shots) => html`<div class="guide-shots">${shots}</div>`;
const gWhen = (rows) => html`<dl class="guide-when">${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>`;

function GuidePage({ which, signedIn }) {
  const tab = (id, label) => html`<a class=${"seg-btn" + (which === id ? " on" : "")} href=${"#/about/" + id} aria-current=${which === id ? "page" : null}>${label}</a>`;
  useEffect(() => { scrollTo(0, 0); }, [which]);
  return html`<div class="auth about"><div class="auth-card about-card guide">
    <div class="brand brand-lg"><span class="logo">${logo}</span>${CFG.appName || "ClassClaim"}</div>
    <nav class="guide-tabs" aria-label="Guides">${tab("members", "For members")}${tab("admins", "For administrators")}</nav>
    ${which === "admins" ? html`<${AdminGuide} />` : html`<${MemberGuide} />`}
    <p class="fine guide-foot">${DISCLAIMER} <a href="#/about">Privacy details</a></p>
    <${PageExit} signedIn=${signedIn} />
  </div></div>`;
}

function MemberGuide() {
  const limit = CFG.weeklyLimit || 4;
  const approval = useApproval();
  return html`
    <p class="guide-eyebrow">For Monon Community Center members</p>
    <h1>Monon group fitness classes, made easy.</h1>
    <p class="guide-lede">See every group fitness class and how full it is, get booked the second booking opens, and get reminded before you go. ClassClaim does the clicking for you.</p>

    <div class="guide-callout"><b>Set it once. Booked every week.</b> Put your regular classes on AutoBook once, and ClassClaim claims each one the moment booking opens, every week.</div>
    ${gShots(gShot("schedule", "Every class and how full it is"), gShot("class", "Book now, or AutoBook every week"), gShot("weekly", "Your weekly classes"))}

    <h2>Everything else it does</h2>
    <div class="guide-cards">
      ${gCard("blue", "Your coach", "A short, personal note each day about your streak, badges and classes.")}
      ${gCard("blue", "Badges and streaks", "14 badges and a weekly streak, just for you.")}
      ${gCard("red", "See how full it is", "Fill bars, spots left and waitlist counts.")}
      ${gCard("yellow", "Your place in line", "How many ClassClaim members are ahead of you on a waitlist.")}
      ${gCard("purple", "Booked at the open", "One class or many, claimed the second booking opens.")}
      ${gCard("green", "Or just a nudge", "Rather book yourself? Get a reminder when booking opens instead.")}
      ${gCard("red", "Reminders", "Email summaries, and a nudge 30 minutes before class.")}
      ${gCard("blue", "Notifications", "Booked, waitlisted or changed? Your phone tells you.")}
      ${gCard("purple", `"Can't make it"`, "One tap gives your spot to someone else.")}
      ${gCard("green", "Keeps up with changes", "Moved, cancelled or renamed for the week? You're told.")}
      ${gCard("green", "Installs like an app", "Add it to your home screen. No app store needed.")}
      ${gCard("yellow", "Easy to read", "Large text and dark mode, from the account menu.")}
    </div>

    <h2>Your coach</h2>
    <p>At the top of My classes, and in your morning email, a short note written for you each day about your streak, badges you're close to, your routine and what's coming up.</p>
    <ul>
      <li><b>A class suggestion</b> now and then (at most about once a week), only for classes with open spots. <b>Not for me</b> hides it for good.</li>
      <li><b>A heads-up</b> if one of your classes is removed or changed.</li>
      <li><b>Sundays</b> look back on your week. Tap the coach to read it all and set <b>your goals</b>.</li>
    </ul>

    <h2>Badges and your streak</h2>
    <p>Your streak counts weeks in a row with at least 2 classes (Sunday to Saturday). Badges celebrate milestones, variety and being a good sport, and nobody else sees them. One class short on a Saturday? A notification that morning points to a class with room.</p>
    ${gShots(gShot("coach", "Your coach and streak, on My classes"), gShot("badges", "Badges"))}

    <h2>What you'll hear, and when</h2>
    ${gWhen([
      ["When booking opens", "Booked, waitlisted (only if you allowed it) or missed: you're told. Booking yourself? A reminder instead."],
      ["7 PM the night before", html`Email summary of tomorrow's classes, each with <b>Can't make it</b>.`],
      ["5 AM the day of", "Optional morning email with today's classes and your coach's note."],
      ["30 minutes before", html`A notification with <b>Can't make it</b>, so your spot can go to someone else.`],
      ["Anytime", "A class moves or is cancelled, a badge is earned, or a weekly spot opens up for you."],
      ["The 1st of the month", "Confirm the weekly classes you still want. Unconfirmed ones pause on the 5th."],
    ])}

    <h2>Playing fair</h2>
    <ul>
      <li>Up to <b>${limit} weekly classes</b> per person. Classes that rarely fill <b>don't count</b>, so you can AutoBook more of those (${CFG.totalLimit || 15} in all).</li>
      <li><b>Popular classes</b> keep spots open for people who book by hand. Join the line and you'll get the next weekly spot.</li>
      <li>Waitlists only if you say so, and giving a spot back is one tap.</li>
    </ul>

    <h2>How to join</h2>
    <ol>
      <li>Go to <b>ClassClaim.cc</b> on your phone or computer.</li>
      <li>Enter the email (or username) you use for Monon classes.</li>
      ${approval && html`<li>Get a quick OK: ClassClaim is invite-only, and each new member is approved by hand.</li>`}
      <li>Sign in with the emailed code, then install it and turn on notifications.</li>
    </ol>`;
}

function AdminGuide() {
  const limit = CFG.weeklyLimit || 4;
  const approval = useApproval();
  return html`
    <p class="guide-eyebrow">For Monon Community Center staff and administrators</p>
    <h1>How ClassClaim works, and how it keeps classes fair</h1>
    <p class="guide-lede">ClassClaim is a web app that books Monon group fitness classes the moment booking opens, reminds members before class and makes it easy to give a spot back. It is independent${approval ? " and invite-only" : ""}. This guide explains how it works, the tools it gives administrators, and how it keeps classes fair for everyone, including people who don't use it.</p>

    <h2>How it works</h2>
    <p>Members pick classes once, or put them on AutoBook to be booked every week. When booking opens, ClassClaim books through the public schedule with the member's own email, joining a waitlist only if they allowed it. Members who'd rather book themselves can get a reminder the moment booking opens instead.</p>

    <h2>AutoBook, with guardrails</h2>
    <div class="guide-callout warm"><b>The fair worry:</b> if software grabs spots the second booking opens, people who book by hand could be shut out, and spots could be held by people who stopped coming. ClassClaim is built around these limits so that doesn't happen:</div>
    <div class="guide-cards">
      ${gCard("green", "A limit per person", `Up to ${limit} weekly AutoBook classes each. Classes that rarely fill don't count, up to ${CFG.totalLimit || 15} in all. The admin can change both numbers.`)}
      ${gCard("red", "Limits on popular classes", "On classes that fill within about an hour, only half the spots (adjustable) can be booked by AutoBook. The rest stay open for people booking by hand.")}
      ${gCard("purple", "Monthly check-in", "On the 1st, members confirm the weekly classes they still want. Anything not confirmed by the 5th is paused.")}
      ${gCard("yellow", "Giving spots back is easy", `The evening email, morning email and 30-minute reminder each have a "Can't make it" button that unbooks them and frees the spot.`)}
      ${gCard("blue", "No special access", `The same public schedule and rules as everyone, with requests labeled ClassClaim.cc. ${approval ? "Members are approved by hand." : "Members join with their own Monon class account."}`)}
      ${gCard("teal", "An off switch", "One switch pauses all booking, syncing and cancelling instantly, for example if the Monon Center asks.")}
    </div>

    <h2>Helping people get into the classes they need</h2>
    <div class="guide-cards two">
      ${gCard("green", "A fair line for popular classes", "When a limited class's weekly spots are taken, members join a line. When one frees up, the next person gets 24 hours to claim it.")}
      ${gCard("blue", "Spots go back into circulation", `"Can't make it" unbooks them on the real schedule, so the spot opens up for anyone, including people on the waitlist.`)}
      ${gCard("purple", "Follows schedule changes", "Checked hourly. A class renamed for one week is still booked; moved or cancelled classes are flagged.")}
      ${gCard("yellow", "Points to classes with room", "The coach only suggests classes with open spots, and members see fill bars and waitlists before they choose.")}
    </div>

    <h2>Admin tools</h2>
    <div class="guide-cards">
      ${gCard("blue", "Members and approvals", "Choose whether new members need approval (admins are notified either way), remove a member if needed, and mark trusted members who skip the check-in.")}
      ${gCard("green", "Fair-use settings", "The weekly limit, which classes don't count toward it, the share of spots on popular classes, and which classes are limited, suggested by how fast they fill.")}
      ${gCard("red", "Controls and tests", "Pause all booking, switch the AI coach on or off, and send test emails and notifications.")}
    </div>
    ${gShots(gShot("admin-stats", "Activity at a glance"), gShot("admin-limits", "Popular class limits"), gShot("admin-coach", "Coach today"))}
    <p class="guide-after"><b>Activity at a glance,</b> for the last 30 days and all time: members, weekly AutoBook classes, classes booked, spots given back, classes skipped before booking, and weekly classes paused at check-in.</p>

    <h2>Class insights for the Monon Center</h2>
    <p>ClassClaim records how full every class gets on the public schedule, counting everyone, not just its own members, with extra readings after booking opens to measure fill speed. Over 4 weeks, 12 weeks or all time:</p>
    <div class="guide-cards">
      ${gCard("blue", "The headline numbers", "Classes held and cancelled, average fill, share that were full or had a waitlist, and share booked through ClassClaim.")}
      ${gCard("red", "Demand", "The most in-demand classes (candidates for a bigger room or another session) and those with room to grow.")}
      ${gCard("green", "Patterns", "A day-and-time grid, fill by class type, how fast classes fill, and a spreadsheet export.")}
    </div>
    ${gShots(gShot("insights", "Class insights"))}
    <div class="guide-callout"><b>Could come next: confirming attendance.</b> Today ClassClaim knows who booked, but not who came. With the Monon Center's check-in records, such as the front-desk scans, it could show who signed up but didn't attend, no-show rates by class, day and time, and remind members who often miss a class to give the spot back. This would only be built with the Monon Center's agreement.</div>

    <h2>Reminders and notifications</h2>
    <p>Push notifications on phones, with email as a fallback.</p>
    ${gWhen([
      ["When booking opens", "Booked, waitlisted or missed. Or, for people who book themselves, a reminder that it's open."],
      ["7 PM the night before", `Email of tomorrow's classes, each with "Can't make it." On by default.`],
      ["5 AM the day of", "Optional email with today's classes and the coach's note; on Sundays, a look back at the week."],
      ["30 minutes before", `A reminder with "Can't make it," the last good chance to free a spot.`],
      ["As things happen", "A class moves or is cancelled, a spot opens in the line, a badge is earned, the monthly check-in."],
    ])}

    <h2>The AI coach, and badges</h2>
    <p>Each member gets one short, encouraging note a day on My classes and in the morning email, written by Anthropic's Claude from their own classes. It notices streaks and badges and, at most about once a week, suggests a class with open spots. Badges and a weekly streak give people a reason to keep coming.</p>
    <p>Admins can switch the coach off and see every note in one place, for a few cents a month. Claude never sees emails, and Anthropic doesn't train on it.</p>

    <h2>Privacy and data</h2>
    <div class="guide-cards">
      ${gCard("green", "Minimal data", "Email, name on the class schedule, classes picked and booked, and notification settings. Nothing else.")}
      ${gCard("blue", "Nothing sensitive", "No passwords (the schedule signs in by email), no payment details, no ads or tracking.")}
      ${gCard("purple", "Never sold or shared", "Used only to run ClassClaim. Members can ask to have their data deleted at any time.")}
    </div>

    <h2>See it for yourself</h2>
    <p>The demo uses the real class schedule with pretend bookings: <a href="?demo">member demo</a> · <a href="?demo=admin">admin demo</a>.</p>`;
}

// ---------------------------------------------------------------------------
// Welcome: sign in, or ask for access

function AuthScreen({ backend }) {
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [useName, setUseName] = useState(false);
  const [state, setState] = useState({ step: "form" });
  const demoUrl = location.pathname + "?demo";
  const [ask, setAsk] = useState(false);
  const approval = useApproval();
  // On a computer, put the cursor in the email box. Not on phones, where the keyboard would cover the page.
  const emailBox = useRef(null);
  useEffect(() => { if (matchMedia("(hover: hover) and (pointer: fine)").matches) emailBox.current?.focus({ preventScroll: true }); }, []);
  const submit = async (e) => {
    e.preventDefault();
    setState({ step: "busy" });
    try {
      const r = await backend.start(email.trim(), useName ? username.trim() : "", inviteCode());
      setState({ step: r.status, name: r.name, joined: r.joined });
    } catch (err) {
      setState({ step: "form", error: err.message });
    }
  };
  const first = state.name ? state.name.split(" ")[0] : "";
  const demo = html`
    <a class="btn btn-soft btn-block" href=${demoUrl}><${Icon} name="bolt" />Try the demo</a>
    <p class="fine center">The demo uses the real class schedule with pretend bookings, so you can see how it works.</p>`;
  const again = html`<button class="linkish" onClick=${() => setState({ step: "form" })}>Use a different email</button>`;
  const [code, setCode] = useState("");
  const verify = async (e) => {
    e.preventDefault();
    setState((s) => ({ ...s, verifying: true, codeError: null }));
    try { await backend.verifyCode(email.trim(), code); }
    catch (err) { setState((s) => ({ ...s, verifying: false, codeError: /expired|invalid/i.test(err.message) ? "That code didn't work. Check it, or go back and send a new one." : err.message })); }
  };

  let body;
  if (state.step === "link_sent") {
    body = html`
      <div class="auth-icon good"><${Icon} name="check" size=${26} /></div>
      <h1>${state.joined ? `You're in${first ? `, ${first}` : ""}!` : "Check your email"}</h1>
      ${state.joined && html`<p>We found your Monon Community Center account${state.name ? html` (<b>${state.name}</b>)` : ""} and your ClassClaim account is ready.</p>`}
      <p>We sent a sign-in email to <b>${email.trim()}</b>. Enter the 6-digit code from it here, or tap its link on this device. Either way, this device stays signed in from then on.</p>
      <form onSubmit=${verify} class="form">
        <label>6-digit code
          <input class="code-input" type="text" inputmode="numeric" autocomplete="one-time-code" required
            placeholder="••••••" value=${code}
            onInput=${(e) => { const d = e.target.value.replace(/\D/g, "").slice(0, 10); e.target.value = d; setCode(d); }} /></label>
        ${state.codeError && html`<div class="form-error">${state.codeError}</div>`}
        <button class="btn btn-primary btn-block" disabled=${state.verifying || code.length < 6}>
          ${state.verifying ? "Signing in…" : "Sign in"}</button>
      </form>
      <p class="fine">It can take a minute to arrive. Check spam if you don't see it.</p>
      ${again}`;
  } else if (state.step === "requested" || state.step === "pending") {
    body = html`
      <div class="auth-icon good"><${Icon} name="check" size=${26} /></div>
      <h1>${state.step === "requested" ? `Found you${first ? `, ${first}` : ""}!` : "Still waiting for approval"}</h1>
      <p>${state.step === "requested"
        ? html`We found your Monon Community Center account${state.name ? html` (<b>${state.name}</b>)` : ""} and linked it. ClassClaim is invite-only, so your access is now <b>waiting for approval</b>.`
        : html`Your request for <b>${email.trim()}</b> is waiting for approval.`}</p>
      <p>Once you're approved, we'll email you a sign-in link.</p>
      ${demo}
      ${again}`;
  } else if (state.step === "rejected") {
    body = html`
      <h1>Not approved</h1>
      <p>Your request to join ClassClaim wasn't approved. If you think that's a mistake, contact the person who told you about it.</p>
      ${again}`;
  } else {
    body = html`
      <p class="auth-what">ClassClaim books Monon Community Center group fitness classes for you, the moment booking opens.</p>
      <h1>Start with your email</h1>
      <p>New here or coming back, just enter your email. ${approval ? "There's no password to make." : "We'll send you a 6-digit code to sign in, so there's no password to make."}</p>
      <form onSubmit=${submit} class="form auth-start">
        <label>Your email
          <input ref=${emailBox} type="email" required autocomplete="email" placeholder="you@example.com" value=${email} onInput=${(e) => setEmail(e.target.value)} /></label>
        ${useName ? html`
          <label>Monon schedule username
            <input type="text" required autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="username"
              placeholder="The name you sign in with" value=${username} onInput=${(e) => setUsername(e.target.value)} /></label>
          <p class="fine">Enter the <b>exact username</b> you sign in with on the Monon class schedule. We'll use your email for sign-in codes and reminders.${" "}<button type="button" class="inline-link" onClick=${() => setUseName(false)}>I sign in with my email</button></p>`
        : html`
          <p class="fine">Use the <b>exact same email</b> you use to sign up for classes at the Monon Center.${" "}<button type="button" class="inline-link" onClick=${() => setUseName(true)}>I use a username</button></p>`}
        ${state.error && html`<div class="form-error">${state.error}</div>`}
        <button class="btn btn-primary btn-block" disabled=${state.step === "busy"}>
          ${state.step === "busy" ? "Checking…" : approval ? "Continue" : "Email me a code"}</button>
      </form>
      <div class="auth-learn">
        <h2>Want to look around first?</h2>
        <a href="#/about/members"><${Icon} name="info" size=${16} />What ClassClaim does</a>
        <a href=${demoUrl}><${Icon} name="bolt" size=${16} />Try the demo</a>
        <a href="#/about/admins"><${Icon} name="chart" size=${16} />For Monon Center administrators</a>
      </div>
      <div class="auth-links"><a href="#/about"><${Icon} name="info" size=${15} />Privacy</a><button type="button" class="linkish auth-link" onClick=${() => setAsk(true)}><${Icon} name="chat" size=${15} />Questions?</button></div>`;
  }
  return html`
    <div class="auth">
      <div class="auth-card">
        <div class="brand brand-lg"><span class="logo">${logo}</span>${CFG.appName || "ClassClaim"}</div>
        ${body}
        <p class="fine auth-foot">${DISCLAIMER}</p>
      </div>
      ${ask && html`<${FeedbackDialog} backend=${backend} kind="question" signedIn=${false} onClose=${() => setAsk(false)} />`}
    </div>`;
}

const logo = html`<svg viewBox="0 0 100 100" width="28" height="28" aria-hidden="true">
  <rect width="100" height="100" rx="22" fill="var(--accent)" />
  <path d="M67.6 26.8A30 30 0 1 0 67.6 73.2" fill="none" stroke="#fff" stroke-width="8.5" stroke-linecap="round" />
  <path d="M60.5 38.6A15.5 15.5 0 1 0 60.5 61.4" fill="none" stroke="#fff" stroke-width="8.5" stroke-linecap="round" opacity=".55" />
  <path d="M55 51l8 8L84 32" fill="none" stroke="#fff" stroke-width="8.5" stroke-linecap="round" stroke-linejoin="round" />
</svg>`;

// ---------------------------------------------------------------------------
// App shell

// On phones the main tabs are a bar at the bottom. It steps aside while the on-screen keyboard is open,
// so it never sits on top of the keyboard. (Going by the space left, not just focus: a phone's back button
// can put the keyboard away while the field keeps its focus.)
function useKeyboardOpen() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    let full = 0, width = 0;
    const check = () => {
      if (innerWidth !== width) { width = innerWidth; full = 0; }
      const h = vv.height * vv.scale;
      full = Math.max(full, h);
      const typing = document.activeElement?.matches?.("input, textarea, [contenteditable]");
      document.documentElement.classList.toggle("keyboard-open", !!typing && h < full * 0.78);
    };
    check();
    vv.addEventListener("resize", check);
    document.addEventListener("focusin", check);
    document.addEventListener("focusout", check);
    return () => {
      vv.removeEventListener("resize", check);
      document.removeEventListener("focusin", check);
      document.removeEventListener("focusout", check);
    };
  }, []);
}

function useRoute() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const f = () => setHash(location.hash);
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  const parts = hash.replace(/^#\/?/, "").split("/");
  return { name: parts[0] || "schedule", arg: parts[1] };
}

function App({ backend }) {
  const route = useRoute();
  useKeyboardOpen();
  // Each page starts at its top (the phone's bottom bar can switch pages from anywhere on one).
  const lastPage = useRef(route.name);
  useLayoutEffect(() => {
    if (lastPage.current !== route.name) scrollTo(0, 0);
    lastPage.current = route.name;
  }, [route.name]);
  const [session, setSession] = useState(undefined);
  const [stalled, setStalled] = useState(false);
  const [raw, setRaw] = useState(null);
  const [error, setError] = useState(null);
  const [linking, setLinking] = useState(null);
  const [openSlot, setOpenSlot] = useState(null);
  const [busy, setBusy] = useState(false);
  const [working, setWorking] = useState(""); // what the "working on it" pop-up says
  const [menu, setMenu] = useState(false);
  // Account menu: a pop-up over a blurred page. It lives outside the header (whose own blur would trap it),
  // is placed under the avatar once the page is locked, and closes on an outside tap, Escape, resize or page change.
  const meRef = useRef(null);
  const [menuPos, setMenuPos] = useState(null);
  useEffect(() => {
    if (!menu) return setMenuPos(null);
    const root = document.documentElement;
    root.classList.add("menu-open");
    const r = meRef.current.getBoundingClientRect();
    setMenuPos({ top: r.bottom + 8, right: Math.max(12, root.clientWidth - r.right) });
    const close = () => setMenu(false);
    const key = (e) => e.key === "Escape" && close();
    document.addEventListener("keydown", key);
    addEventListener("resize", close);
    addEventListener("hashchange", close);
    return () => {
      root.classList.remove("menu-open");
      document.removeEventListener("keydown", key);
      removeEventListener("resize", close);
      removeEventListener("hashchange", close);
    };
  }, [menu]);
  const [support, setSupport] = useState(false);
  const [feedback, setFeedback] = useState(false);
  const [about, setAbout] = useState(false);
  const [moreApps, setMoreApps] = useState(false);
  const [loginDlg, setLoginDlg] = useState(false);
  const [installHelp, setInstallHelp] = useState(false);
  const [notifyPrompt, setNotifyPrompt] = useState(false);
  const [notifyHint, setNotifyHint] = useState(null); // { slot, kind, again }: the small ask inside a class
  const [, setLineClosed] = useState(0);
  const installer = useInstall();
  const push = usePush(backend);
  const [syncing, setSyncing] = useState(false);
  // Refresh the class schedule and this member's own bookings from the class site.
  const [runner, setRunner] = useState(0);
  const runRef = useRef(null);
  useMascot(runRef, runner, (m, el) => m.syncRun(el, () => setRunner(0)), 50);
  const syncNow = async () => {
    setSyncing(true);
    if (mascotTurn("sync", 0.34, 5)) setRunner((n) => n + 1);
    try {
      const [r] = await Promise.all([backend.syncNow(), backend.link()]);
      await reload();
      toast(r?.skipped ? "Already up to date (synced in the last few minutes)." : "Synced with the class site.", "good");
    } catch (e) {
      toast(e.message, "bad");
    } finally {
      setSyncing(false);
    }
  };
  const [toasts, setToasts] = useState([]);
  // Demo only: ?demo&now=2027-01-03T10:00 pretends it's that moment (for trying the monthly check-in).
  const fakeNow = backend.mode === "demo" && new URLSearchParams(location.search).get("now");
  // Demo only: ?demo&slow=8 makes each action take 8 seconds (for trying the "working on it" pop-up).
  const fakeSlow = backend.mode === "demo" ? Number(new URLSearchParams(location.search).get("slow")) || 0 : 0;
  const clock = () => (fakeNow ? new Date(fakeNow) : new Date());
  const [now, setNow] = useState(clock());
  const [filters, setFilters] = useState({ q: "", formats: new Set(), mine: false });

  const toast = useCallback((text, tone = "info") => {
    const id = Math.random();
    setToasts((t) => [...t, { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  }, []);

  useEffect(() => {
    // Never wait forever: if the sign-in check stalls, show a way out instead of a spinner.
    Promise.race([backend.getSession(), new Promise((_, no) => setTimeout(() => no(new Error("timeout")), 15e3))])
      .then(setSession).catch(() => setStalled(true));
    backend.onAuthChange((s) => setSession(s));
    const t = setInterval(() => setNow(clock()), 30e3);
    return () => clearInterval(t);
  }, []);

  const reload = useCallback(async () => {
    try {
      setRaw(await backend.load());
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => { if (session) reload(); }, [session]);
  useEffect(() => {
    if (!session) return;
    const t = setInterval(reload, 60e3);
    const onShow = () => { if (document.visibilityState === "visible") reload(); };
    document.addEventListener("visibilitychange", onShow);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", onShow); };
  }, [session]);

  // First visit: connect to the member's SuperSaaS account.
  useEffect(() => {
    if (!raw || raw.profile.linked_at || linking) return;
    setLinking({ state: "busy" });
    backend.link().then(() => { setLinking(null); reload(); }).catch((e) => setLinking({ state: "error", message: e.message }));
  }, [raw]);

  // Admins can triple-tap the logo to see the app as a regular member, and again to go back.
  // Only what's shown on this device changes: the account is still an admin.
  const [memberView, setMemberView] = useState(() => { try { return localStorage.getItem("cc.memberView") || ""; } catch { return ""; } });
  const logoTaps = useRef([]);
  const logoTap = () => {
    if (!raw?.profile.is_admin) return;
    const t = Date.now();
    logoTaps.current = [...logoTaps.current.filter((x) => t - x < 900), t];
    if (logoTaps.current.length < 3) return;
    logoTaps.current = [];
    const next = memberView === raw.profile.id ? "" : raw.profile.id;
    try { next ? localStorage.setItem("cc.memberView", next) : localStorage.removeItem("cc.memberView"); } catch { /* private mode */ }
    setMemberView(next);
    toast(next ? "Member view: this is what members see. Triple-tap the logo to go back." : "Admin view is back on.", "good");
  };

  const data = useMemo(() => {
    if (!raw) return null;
    const asMember = !!raw.profile.is_admin && memberView === raw.profile.id;
    const classBySlot = new Map(raw.classes.map((c) => [c.slot_id, c]));
    const requests = raw.requests.map((r) => ({ ...r, cls: classBySlot.get(r.slot_id) }));
    return {
      ...raw,
      profile: asMember ? { ...raw.profile, is_admin: false, trusted: false } : raw.profile,
      asMember,
      requests,
      classBySlot,
      reqBySlot: new Map(requests.map((r) => [r.slot_id, r])),
      aheadBySlot: new Map((raw.ahead ?? []).map((a) => [a.slot_id, a.ahead])),
      ruleByKey: new Map(raw.rules.map((r) => [ruleKey(r.class_name, r.weekday, r.local_time), r])),
      reminders: (raw.reminders ?? []).map((x) => ({ ...x, cls: classBySlot.get(x.slot_id) })),
      remBySlot: new Map((raw.reminders ?? []).filter((x) => x.status === "pending").map((x) => [x.slot_id, x])),
      remRuleByKey: new Map((raw.reminderRules ?? []).map((r) => [ruleKey(r.class_name, r.weekday, r.local_time), r])),
      reminderRules: raw.reminderRules ?? [],
      limits: raw.limits ?? [],
      quotaByKey: raw.quotas ? new Map(raw.quotas.map((x) => [ruleKey(x.n, x.w, x.t), x])) : null,
      limitByKey: new Map((raw.limits ?? []).map((l) => [ruleKey(l.n, l.w, l.t), l])),
      badges: computeBadges(raw.history ?? [], { now: new Date(), formats: FORMATS, classDays: raw.classDays }),
    };
  }, [raw, memberView]);

  // Suggest notifications a couple of seconds after the app opens, when nothing else is on screen.
  useEffect(() => {
    if (!data || notifyPrompt) return;
    if (!shouldPromptNotify(push, data.profile, backend.mode === "demo", Date.now())) return;
    const t = setTimeout(() => shouldPromptNotify(push, data.profile, backend.mode === "demo", Date.now()) && setNotifyPrompt(true), 2500);
    return () => clearTimeout(t);
  }, [!!data, push.state]);

  useEffect(() => { if (notifyHint && notifyHint.slot !== openSlot) setNotifyHint(null); }, [openSlot]);
  // Offer notifications inside the open class, instead of the pop-up. Counts as an ask, even if ignored.
  const offerNotify = (kind, slot) => {
    if (!NOTIFY_HINTS[kind] || slot == null || slot !== openSlot || !shouldHintNotify(push, backend.mode === "demo", Date.now())) return;
    const asked = notifyMemo().asked || 0;
    setNotifyPrompt(false);
    setNotifyHint({ slot, kind, again: asked > 0 });
    notifySave({ asked: asked + 1, last: Date.now() });
  };
  const turnOnNotify = () => push.state === "needs-install" ? setInstallHelp(true)
    : run(() => push.enable(), "Notifications are on for this device.");

  const run = async (fn, okText, label = "One moment…") => {
    setBusy(true);
    setWorking(label);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("That took too long. Check your connection and try again.")), 80e3);
    });
    try {
      const work = (async () => { if (fakeSlow) await new Promise((ok) => setTimeout(ok, fakeSlow * 1000)); const r = await fn(); await reload(); return r; })();
      const res = await Promise.race([work, timeout]);
      const text = typeof okText === "function" ? okText(res) : okText;
      if (text) toast(text, "good");
    } catch (e) {
      toast(e.message, "bad");
      reload();
    } finally {
      clearTimeout(timer);
      setWorking("");
      setBusy(false); // always unlock the buttons, even if a request stalled
    }
  };

  // The server doesn't limit admins, so member view applies the weekly limits here (same rules and
  // wording as on_rule_limit in 0026_free_autobooks.sql).
  const memberLimit = (name, weekday, t) => {
    if (!data.asMember) return;
    const use = quotaUse(data);
    if (use.all >= use.total) throw new Error(`You can have up to ${use.total} weekly classes on AutoBook in all. Turn one off or remove it first.`);
    if (use.used >= use.lim && countsToward(data, name, weekday, t) !== false) {
      throw new Error(`This class counts toward your limit of ${use.lim} weekly AutoBook classes, and you've used them all. Turn one off first, or choose a class that rarely fills: those don't count.`);
    }
  };
  const actions = {
    request: (c, jw) => run(() => backend.requestClass(c.slot_id, jw), (r) => (offerNotify(r.status, c.slot_id),
      r.status === "booked" ? `Booked ${c.name}!` : r.status === "waitlisted" ? `You're on the waitlist for ${c.name}.`
        : r.status === "scheduled" ? `We'll book ${c.name} when it opens.` : r.message || `Status: ${r.status}`),
      new Date(c.opens_at) > new Date() ? "Setting up AutoBook…" : c.booked >= c.capacity ? "Joining the waitlist…" : "Booking your spot…"),
    cancel: (c) => {
      const was = data.reqBySlot.get(c.slot_id)?.status, waiting = was === "waitlisted";
      return run(() => backend.cancelClass(c.slot_id), (r) => r.status === "skipped" ? "AutoBook turned off for this class."
        : waiting ? `You're off the waitlist for ${c.name}.` : `You're unbooked from ${c.name}.`,
        waiting ? "Leaving the waitlist…" : was === "booked" ? "Giving up your spot…" : "Turning off AutoBook…");
    },
    addRule: (c) => run(() => { memberLimit(c.name, c.weekday, c.local_time); return backend.addRule({ class_name: c.name, weekday: c.weekday, local_time: c.local_time, join_waitlist: true }); },
      () => (offerNotify("scheduled", c.slot_id), `${c.name} will be booked every ${DAYS[c.weekday]}.`), "Setting up AutoBook…"),
    updateRule: (r, patch) => run(() => { if (patch.active && !r.active) memberLimit(r.class_name, r.weekday, r.local_time); return backend.updateRule(r.id, patch); }, patch.active === false ? "Paused." : "Resumed."),
    deleteRule: (r) => run(() => backend.deleteRule(r.id), "Taken off AutoBook.", "Turning off AutoBook…"),
    addReminder: (c) => run(() => backend.addReminder(c.slot_id), () => (offerNotify("reminder", c.slot_id), `We'll remind you when booking opens for ${c.name}.`)),
    cancelReminder: (x, c) => run(() => backend.cancelReminder(x.id), `Reminder for ${c.name} turned off.`),
    addReminderRule: (c) => run(() => backend.addReminderRule({ class_name: c.name, weekday: c.weekday, local_time: c.local_time }),
      () => (offerNotify("reminder", c.slot_id), `You'll get a reminder every ${DAYS[c.weekday]} when booking opens for ${c.name}.`)),
    deleteReminderRule: (r) => run(() => backend.deleteReminderRule(r.id), "Weekly reminder removed."),
    classHappened: (c) => run(() => backend.classHappened(c.slot_id), `${c.name} is marked as held.`),
    setClassQuota: (c, mode) => run(() => backend.setClassQuota(c.name, c.weekday, c.local_time, mode),
      mode === "auto" ? `${c.name} is back to automatic.` : mode === "free" ? `${c.name} no longer counts toward the weekly limit.` : `${c.name} now counts toward the weekly limit.`),
    setClassLimit: (c, on) => run(() => backend.setClassLimit(c.name, c.weekday, c.local_time, on),
      on ? `${c.name} on ${DAYS[c.weekday]}s is now limited.` : `${c.name} on ${DAYS[c.weekday]}s is no longer limited.`),
    joinLine: (c) => run(() => backend.joinLimitLine({ class_name: c.name, weekday: c.weekday, local_time: c.local_time }),
      `You're in line. We'll let you know when a weekly spot opens in ${c.name}.`),
    leaveLine: (c) => run(() => backend.leaveLimitLine({ class_name: c.name, weekday: c.weekday, local_time: c.local_time }), "You've left the line."),
    confirmRules: (ids) => run(() => backend.confirmRules(ids), ids ? "Kept. It'll keep booking every week." : "All kept. Thanks for checking in!"),
    setConfirmEmail: (v) => run(() => backend.setConfirmEmail(data.profile.id, v), v ? "Check-in emails are back on." : "Check-in emails turned off."),
    setCoachGoals: (goals) => run(() => backend.setCoachGoals(data.profile.id, goals), "Saved. Your coach will use these."),
    addCoachSkip: (skip, text) => run(() => backend.addCoachSkip(skip), text),
    removeCoachSkip: (k, label) => run(() => backend.removeCoachSkip(k.id), `${label} can be suggested again.`),
  };

  if (route.name === "about") return ["members", "admins"].includes(route.arg)
    ? html`<${GuidePage} which=${route.arg} signedIn=${!!session} />`
    : html`<${AboutPage} signedIn=${!!session} />`;
  if (route.name === "email" && route.arg) return html`<${EmailAction} backend=${backend} token=${route.arg} signedIn=${!!session} />`;
  if (session === undefined && stalled) return html`<div class="loading"><div class="empty">ClassClaim is taking longer than usual to start.<br />
    <button class="btn btn-primary mt" onClick=${() => location.reload()}>Reload</button></div></div>`;
  if (session === undefined) return html`<div class="loading"><div class="spinner"></div></div>`;
  if (!session) return html`<${AuthScreen} backend=${backend} />`;
  if (route.name === "join") { location.hash = "#/schedule"; }
  if (error && !data) return html`<div class="loading"><div class="empty">${error}<br /><button class="btn btn-ghost mt" onClick=${reload}>Try again</button></div></div>`;
  if (!data) return html`<div class="loading"><div class="spinner"></div></div>`;

  const tabs = [["schedule", "Schedule", "calendar"], ["plan", "My classes", "checkCircle"], ["changes", "Changes", "swap"], ["invite", "Invite", "userPlus"],
    ...(data.profile.is_admin ? [["requests", "Admin", "tool"]] : [])];
  const tabOn = (k) => page === k || (k === "requests" && page === "insights") || (k === "plan" && page === "badges");
  // Tapping the tab you're already on goes back to the top.
  const tabTap = (k) => { if (page === k) scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }); };
  const pendingCount = data.pending?.length ?? 0;
  const myCount = data.requests.filter((r) => r.cls && !r.cls.removed_at && new Date(r.cls.starts_at) > now && ["booked", "waitlisted", "scheduled"].includes(r.status)).length;
  const st = data.status;
  const page = route.name;

  return html`
    ${backend.mode === "demo" && html`<div class="demo-bar">Demo: real schedule, pretend bookings. Nothing is sent to the class site. <a href=${location.pathname}>Exit demo</a></div>`}
    <header class="top">
      <a class="brand" href="#/schedule" onClick=${logoTap}><span class="logo">${logo}</span><span>${CFG.appName || "ClassClaim"}</span></a>
      <nav class="tabs" aria-label="Main">
        ${tabs.map(([k, label, icon]) => html`<a href=${"#/" + k} class=${tabOn(k) ? "on" : ""} aria-current=${page === k ? "page" : null} onClick=${() => tabTap(k)}><span class="tab-icon" aria-hidden="true"><${Icon} name=${icon} size=${23} /></span><span>${label}</span>${k === "plan" && myCount > 0 && html`<span class="count">${myCount}</span>`}${k === "requests" && pendingCount > 0 && html`<span class="count count-alert">${pendingCount}</span>`}</a>`)}
      </nav>
      <div class="top-right">
        <button class="sync ${st?.last_sync_ok === false ? "bad" : ""} ${syncing ? "spinning" : ""}" onClick=${syncNow} disabled=${syncing}
          title=${st?.last_sync_ok === false ? (st?.last_sync_error || "Sync problem") : "Sync now"} aria-label="Sync now">
          <i></i><span>${syncing ? "Syncing…" : st?.last_sync_ok === false ? "Sync problem" : `Synced ${ago(st?.last_sync_at)}`}</span>
          <${Icon} name="refresh" size=${15} /></button>
        <${ThemeToggle} />
        <button class="me" ref=${meRef} onClick=${() => setMenu(!menu)} aria-label="Account" aria-expanded=${menu}>
          <span class="avatar">${(data.profile.full_name || data.profile.email)[0].toUpperCase()}</span>
        </button>
      </div>
      ${runner > 0 && html`<div class="sync-run" ref=${runRef} key=${runner} aria-hidden="true"></div>`}
    </header>
      ${menu && menuPos && html`
        <div class="scrim" onClick=${() => setMenu(false)}></div>
        <div class="menu" style=${{ top: menuPos.top + "px", right: menuPos.right + "px", maxHeight: `calc(100dvh - ${menuPos.top + 12}px)` }}>
          <div class="menu-head"><b>${data.profile.full_name || "Not linked yet"}</b><span>${data.profile.email}</span></div>
          ${push.state === "needs-install" ? html`<button class="menu-item" onClick=${() => { setMenu(false); setInstallHelp(true); toast("On iPhone, add ClassClaim to your Home Screen first, then turn on notifications from the app.", "info"); }}><${Icon} name="bell" />Notifications<span class="menu-hint">Install first</span></button>`
            : ["on", "off", "denied"].includes(push.state) && html`<label class="menu-item"><${Icon} name="bell" />Notifications
            <span class="switch sm"><input type="checkbox" checked=${push.state === "on"} disabled=${busy}
              onChange=${(e) => run(() => (e.target.checked ? push.enable() : push.disable()), e.target.checked ? "Notifications are on for this device." : "Notifications turned off for this device.")} /><span></span></span></label>`}
          ${CFG.emailNotices && html`<label class="menu-item"><${Icon} name="mail" />Evening email summary
            <span class="switch sm"><input type="checkbox" checked=${data.profile.daily_email}
              onChange=${(e) => run(() => backend.setDailyEmail(data.profile.id, e.target.checked), e.target.checked ? "You'll get tomorrow's classes each evening." : "Evening emails turned off.")} /><span></span></span></label>`}
          ${CFG.emailNotices && html`<label class="menu-item"><${Icon} name="sun" />Morning email summary
            <span class="switch sm"><input type="checkbox" checked=${!!data.profile.morning_email}
              onChange=${(e) => run(() => backend.setMorningEmail(data.profile.id, e.target.checked), e.target.checked ? "You'll get the day's classes each morning at 5 AM." : "Morning emails turned off.")} /><span></span></span></label>`}
          <${LargeTextItem} />
          ${!installer.hidden && html`<button class="menu-item" onClick=${() => { setMenu(false); installer.install(() => setInstallHelp(true)); }}><${Icon} name="download" />Install as an app</button>`}
          <a class="menu-item" href="#/badges" onClick=${() => setMenu(false)}><span class="menu-emoji">🏅</span>Badges<span class="menu-hint">${data.badges.earnedCount} earned</span></a>
          <button class="menu-item" onClick=${() => { setMenu(false); setLoginDlg(true); }}><${Icon} name="user" />Monon schedule login<span class="menu-hint">${data.profile.supersaas_login || "Email"}</span></button>
          <a class="menu-item" href=${CFG.scheduleUrl} target="_blank" rel="noopener"><${Icon} name="clock" />Open the original schedule</a>
          <button class="menu-item" onClick=${() => { setMenu(false); setFeedback(true); }}><${Icon} name="chat" />Send feedback</button>
          <button class="menu-item" onClick=${() => { setMenu(false); setAbout(true); }}><${Icon} name="info" />About</button>
          ${CFG.otherApps?.length > 0 && html`<button class="menu-item" onClick=${() => { setMenu(false); setMoreApps(true); }}><${Icon} name="grid" />More from Ben</button>`}
          ${CFG.venmoUser && data.settings?.show_support && html`<button class="menu-item" onClick=${() => { setMenu(false); setSupport(true); }}><${Icon} name="heart" />Support ClassClaim</button>`}
          <button class="menu-item" onClick=${() => backend.signOut()}><${Icon} name="close" />${backend.mode === "demo" ? "Reset demo" : "Sign out"}</button>
          <p class="menu-note">${DISCLAIMER}</p>
        </div>`}

    <main>
      ${data.settings?.booking_paused && html`<div class="notice bad"><${Icon} name="pause" /><span>ClassClaim is paused right now, so it isn't booking anything. Please use the <a href=${CFG.scheduleUrl} target="_blank" rel="noopener">official schedule</a> for now.</span></div>`}
      ${linking && html`<div class="notice ${linking.state === "error" ? "bad" : ""}">
        ${linking.state === "busy" ? html`<div class="spinner sm"></div> Connecting to your SuperSaaS account…`
          : html`<${Icon} name="alert" /> ${linking.message} <button class="btn btn-ghost btn-sm" onClick=${() => setLoginDlg(true)}>Set username</button> <button class="btn btn-ghost btn-sm" onClick=${() => setLinking(null) || reload()}>Retry</button>`}
      </div>`}
      <${FriendJoined} data=${data} />
      ${page === "plan" ? html`<${PlanView} data=${data} now=${now} onOpen=${setOpenSlot} actions=${actions} busy=${busy}
          notifyLine=${!notifyPrompt && showNotifyLine(push, data.profile, backend.mode === "demo", Date.now()) && html`<${NotifyLine} push=${push} busy=${busy} onTurnOn=${turnOnNotify}
            onClose=${() => { notifySave({ line: Date.now(), last: Date.now() }); setLineClosed((n) => n + 1); }} />`} />`
        : page === "changes" ? html`<${ChangesView} data=${data} onOpen=${setOpenSlot} />`
        : page === "badges" ? html`<${BadgesView} data=${data} />`
        : page === "insights" && data.profile.is_admin ? html`<${InsightsView} backend=${backend} now=${now} />`
        : page === "requests" && data.profile.is_admin ? html`<${RequestsView} data=${data} backend=${backend} toast=${toast} onChange=${reload} settings=${data.settings} run=${run} busy=${busy} />`
        : page === "invite" ? html`<${InviteView} data=${data} toast=${toast} />`
        : html`<${CheckinBanner} data=${data} now=${now} actions=${actions} busy=${busy} review=${true} /><${ScheduleView} data=${data} now=${now} onOpen=${setOpenSlot} filters=${filters} setFilters=${setFilters} />`}
    </main>

    ${openSlot && html`<${ClassPanel} c=${data.classBySlot.get(openSlot)} data=${data} now=${now} busy=${busy}
        actions=${actions} onClose=${() => setOpenSlot(null)}
        hint=${notifyHint?.slot === openSlot && ["off", "needs-install"].includes(push.state) && html`<${NotifyHint} kind=${notifyHint.kind} push=${push} busy=${busy} again=${notifyHint.again}
          onTurnOn=${turnOnNotify} onClose=${(never) => { if (never) notifySave({ never: true }); setNotifyHint(null); }} />`} />`}
    ${support && html`<${SupportDialog} onClose=${() => setSupport(false)} />`}
    ${feedback && html`<${FeedbackDialog} backend=${backend} signedIn=${true} onClose=${() => setFeedback(false)} />`}
    ${moreApps && html`<${MoreAppsPanel} onClose=${() => setMoreApps(false)} />`}
    ${about && html`<${AboutDialog} onClose=${() => setAbout(false)} />`}
    ${loginDlg && html`<${MononLoginDialog} profile=${data.profile} backend=${backend} toast=${toast} onClose=${() => setLoginDlg(false)}
      onDone=${() => { setLoginDlg(false); setLinking(null); reload(); }} />`}
    ${installHelp && html`<${InstallDialog} onClose=${() => setInstallHelp(false)} />`}
    ${notifyPrompt && !openSlot && !installHelp && !support && !about && !moreApps && html`<${NotifyPrompt} push=${push} run=${run} busy=${busy}
        onInstallHelp=${() => setInstallHelp(true)} onClose=${() => setNotifyPrompt(false)} />`}
    <${Working} label=${working} />
    <${Toasts} toasts=${toasts} />`;
}

createBackend(CFG).then((backend) => (window.__appStarted = true) && render(html`<${App} backend=${backend} />`, document.getElementById("app")));
