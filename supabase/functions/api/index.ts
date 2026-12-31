// ClassClaim API — one Supabase Edge Function that does everything server-side:
//   cron jobs:   sync (refresh class list), run (book classes as their window opens)
//   public:      join (redeem an invite link), feedback
//   feed key:    class_feed (one member's upcoming classes, read-only)
//   signed-in:   link, refresh, request, cancel, push_subscribe/unsubscribe
//   admin:       invite
//
// Deploy with `supabase functions deploy api --no-verify-jwt` (auth is checked in here),
// or paste this file into the Supabase dashboard's Edge Function editor.

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk@1.23.0";
import { jsonSchemaOutputFormat } from "npm:@anthropic-ai/sdk@1.23.0/helpers/json-schema";
// The same badge rules the app uses (web/badges.js), pinned to a commit so the two can't drift by surprise.
// When web/badges.js changes, update this commit too.
import { computeBadges } from "https://cdn.jsdelivr.net/gh/BBorne12/classclaim@4706fca76eacb4561e3d860ceff8de5f072ef165/web/badges.js";

const SCHEDULE_URL = Deno.env.get("SCHEDULE_URL") ??
  "https://www.supersaas.com/schedule/Monon_Community_Center/Group_Fitness_Schedule";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
// Newer projects provide secret keys as a JSON map; older ones have the legacy service-role key.
function serverKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    const k = keys.default ?? Object.values(keys)[0];
    if (typeof k === "string" && k) return k;
  } catch { /* fall through */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}
const SERVICE_KEY = serverKey();
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
const APP_URL = Deno.env.get("APP_URL") ?? "https://classclaim.cc/";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const EMAIL_FROM = Deno.env.get("EMAIL_FROM") ?? "";

const LOOKAHEAD_SECONDS = 75; // the per-minute job claims classes opening within this window
const RETRY_WINDOW_SECONDS = 40; // keep retrying this long after a window opens
// Tells the class site's staff who this is and where to read about it.
const USER_AGENT = "ClassClaim/1.0 (+https://classclaim.cc/#/about; independent class booking helper)";

const db: SupabaseClient = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// <parser> ------------------------------------------------------------------
// Plain JavaScript on purpose (no type annotations) so it can be tested in a browser.

function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}

// SuperSaaS encodes times as "local wall-clock seconds" (local time written as if it were UTC).
// from_utc is the page's own list of [transition_utc, offset_seconds, ...], newest first.
function localToUtc(localEpoch, fromUtc) {
  if (!fromUtc || !fromUtc.length) return localEpoch;
  for (let i = 0; i < fromUtc.length; i += 2) {
    const utc = localEpoch - fromUtc[i + 1];
    if (utc >= fromUtc[i]) return utc;
  }
  return localEpoch - fromUtc[fromUtc.length - 1];
}

function pad2(n) { return String(n).padStart(2, "0"); }

function parseSchedulePage(html) {
  const grab = (re) => { const m = html.match(re); return m ? m[1] : null; };
  const num = (name) => {
    const v = grab(new RegExp("[,\\s]" + name + "\\s*=\\s*(-?\\d+)"));
    return v == null ? null : Number(v);
  };
  const arr = (name) => {
    const v = grab(new RegExp("\\b" + name + "\\s*=\\s*(\\[[^\\]]*\\])"));
    try { return v ? JSON.parse(v) : null; } catch { return null; }
  };

  let rows = [];
  const at = html.indexOf("var app=");
  if (at >= 0) {
    const end = html.indexOf("\n", at);
    const literal = html.slice(at + 8, end < 0 ? undefined : end).trim().replace(/;$/, "");
    rows = JSON.parse(literal);
  }

  const fromUtc = arr("from_utc") || [];
  const openTimes = arr("open_times") || [];
  const leadText = grab(/Reservations open (\d+) hours? prior/i);
  const leadHours = leadText ? Number(leadText) : 48;

  let fullName = null;
  const nameInput = grab(/(<input[^>]*name="booking\[full_name\]"[^>]*>)/);
  if (nameInput) {
    const v = nameInput.match(/value="([^"]*)"/);
    if (v && v[1].trim()) fullName = decodeEntities(v[1]).trim();
  }
  // The email on the signed-in Monon account (the booking form is prefilled with it).
  let accountEmail: string | null = null;
  const emailInput = grab(/(<input[^>]*name="booking\[email\]"[^>]*>)/);
  if (emailInput) {
    const v = emailInput.match(/value="([^"]*)"/);
    if (v && v[1].trim()) accountEmail = decodeEntities(v[1]).trim();
  }

  const classes = rows.map((a) => {
    const rawDesc = String(a[8] ?? "").replace(/\r\n/g, "\n");
    const im = rawDesc.match(/Instructor:\s*([^\n]*)/i);
    const startLocal = a[0], endLocal = a[1];
    const d = new Date(startLocal * 1000);
    const weekday = d.getUTCDay();
    // Booking opens N hours before the center opens on the class day (wall-clock time).
    const dayStartLocal = Math.floor(startLocal / 86400) * 86400;
    const openMin = openTimes.length >= 7 ? openTimes[weekday] : 300;
    const opensLocal = dayStartLocal + openMin * 60 - leadHours * 3600;
    return {
      slot_id: a[2],
      name: String(a[7] ?? "").trim(),
      instructor: im ? im[1].trim() || null : null,
      description: rawDesc.replace(/^\s*Instructor:[^\n]*\n*/i, "").trim() || null,
      room: a[10] ? String(a[10]).trim() : null,
      format: a[6],
      capacity: a[3],
      booked: Math.min(a[4], a[3]),
      waitlist: a[9] || 0,
      starts_at: new Date(localToUtc(startLocal, fromUtc) * 1000).toISOString(),
      ends_at: new Date(localToUtc(endLocal, fromUtc) * 1000).toISOString(),
      opens_at: new Date(localToUtc(opensLocal, fromUtc) * 1000).toISOString(),
      local_date: d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()),
      local_time: pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()),
      weekday,
    };
  });

  return {
    classes,
    mine: arr("mine") || [],
    mineShown: !!arr("mine"), // false if the page didn't list this person's bookings at all (not the same as having none)
    role: num("role") ?? 0,
    rpId: num("rp_id"),
    token: num("token"),
    fullName,
    accountEmail,
    leadHours,
    openTimes,
  };
}

function extractFlash(html) {
  const m = html.match(/<div[^>]*(?:id|class)="[^"]*(?:notice|flash|error|alert)[^"]*"[^>]*>([\s\S]{0,600}?)<\/div>/i);
  if (!m) return "";
  return decodeEntities(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}
// </parser> -----------------------------------------------------------------

// ---------------------------------------------------------------------------
// waitlisted is null when the site didn't say.
type Booking = { id: number; waitlisted: boolean | null; madeAt: string | null };

// A cookie-keeping SuperSaaS session for one person.
class SuperSaaS {
  cookies = new Map<string, string>();
  page: ReturnType<typeof parseSchedulePage> | null = null;
  loadedAt = 0; // when we last asked for the page
  // login: what the member types to sign in to the Monon schedule (their email, or a username).
  constructor(public login: string) {}

  // The email SuperSaaS has on file for this account, falling back to the login itself.
  get email() {
    return this.page?.accountEmail || this.login;
  }

  private get loginUrl() {
    return SCHEDULE_URL.replace("/schedule/", "/schedule/login/");
  }

  async request(url: string, init: { method?: string; form?: Record<string, string>; ajax?: boolean } = {}) {
    if (await bookingPaused()) throw new HttpError(503, PAUSED_MSG); // the admin's emergency stop
    let target = new URL(url, SCHEDULE_URL).toString();
    let method = init.method ?? "GET";
    let body: string | undefined = init.form ? new URLSearchParams(init.form).toString() : undefined;
    for (let hop = 0; hop < 8; hop++) {
      const headers = new Headers({ "user-agent": USER_AGENT });
      if (this.cookies.size) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
      if (body) headers.set("content-type", "application/x-www-form-urlencoded");
      if (init.ajax) headers.set("x-requested-with", "XMLHttpRequest");
      const res = await fetch(target, { method, body, headers, redirect: "manual" });
      for (const c of res.headers.getSetCookie()) {
        const pair = c.split(";")[0];
        const i = pair.indexOf("=");
        const k = pair.slice(0, i).trim(), v = pair.slice(i + 1).trim();
        if (!v || /expires=[^;]*1970/i.test(c) || /max-age=0/i.test(c)) this.cookies.delete(k);
        else this.cookies.set(k, v);
      }
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel();
        target = new URL(loc, target).toString();
        method = "GET";
        body = undefined;
        continue;
      }
      return { status: res.status, url: target, html: await res.text() };
    }
    throw new Error("SuperSaaS redirected too many times");
  }

  async loadSchedule() {
    this.loadedAt = Date.now();
    const r = await this.request(SCHEDULE_URL);
    this.page = parseSchedulePage(r.html);
    return this.page;
  }

  async signIn() {
    await this.request(this.loginUrl);
    await this.request(this.loginUrl, { method: "POST", form: { name: this.login, remember: "-" } });
    const page = await this.loadSchedule();
    if (!page.role || !page.fullName) {
      throw new Error(isEmail(this.login)
        ? "SuperSaaS did not accept this email. If you sign in to the Monon schedule with a username, add it from the account menu."
        : "SuperSaaS did not accept this username. Check it matches the one you use on the Monon schedule.");
    }
    if (!isEmail(this.login)) {
      // Username accounts are new to ClassClaim: note what the booking form held, to confirm bookings will match.
      console.log("username sign-in", JSON.stringify({ login: this.login, accountEmail: page.accountEmail ? "present" : "missing" }));
    }
    return page;
  }

  async book(slotId: number, fullName: string): Promise<{ ok: boolean; waitlisted: boolean; message: string }> {
    const before = this.page?.classes.find((c) => c.slot_id === slotId);
    const res = await this.request(SCHEDULE_URL, {
      method: "POST",
      form: {
        "booking[full_name]": fullName,
        "booking[email]": this.email,
        "booking[slot_id]": String(slotId),
        "button": "Book",
      },
    });
    const message = extractFlash(res.html);
    const page = await this.loadSchedule();
    const ok = page.mine.includes(slotId);
    const waitlisted = ok && (/wait/i.test(message) || (!!before && before.booked >= before.capacity));
    return { ok, waitlisted, message };
  }

  // This member's own booking for a class: its id, whether it's on the waitlist, and when it was made.
  async findBooking(slotId: number): Promise<Booking | null> {
    if (!this.page?.rpId) await this.loadSchedule();
    const p = this.page!;
    const r = await this.request(`/ajax/cap_slot/${p.rpId}?slot=${slotId}&token=${p.token}`, { ajax: true });
    let data: { b?: unknown[][]; l?: unknown[][] };
    try { data = JSON.parse(r.html); } catch { return null; }
    const mine = new Set([this.email, this.login].map((x) => x.toLowerCase()));
    const row = (data.b ?? []).find((b) => b.some((v) => typeof v === "string" && mine.has(v.toLowerCase())));
    if (!row) return null;
    // "l" lists the same bookings as shown on the site; its third value is above 0 when the site marks one "Waitlisted".
    const shown = (data.l ?? []).find((x) => x[0] === row[0]);
    const made = Number(row[3]);
    return { id: Number(row[0]), waitlisted: shown ? Number(shown[2]) > 0 : null,
      madeAt: made > 1e9 ? new Date(made * 1000).toISOString() : null };
  }

  async cancel(slotId: number): Promise<{ ok: boolean; message: string }> {
    const bookingId = (await this.findBooking(slotId))?.id;
    if (!bookingId) return { ok: false, message: "Couldn't find your booking for this class on SuperSaaS." };
    const res = await this.request(SCHEDULE_URL, {
      method: "POST",
      form: { "oldbooking[id]": String(bookingId), "oldbooking[slot_id]": String(slotId), "destroy": "Delete" },
    });
    const page = await this.loadSchedule();
    const ok = !page.mine.includes(slotId);
    return { ok, message: extractFlash(res.html) || (ok ? "Cancelled" : "SuperSaaS didn't cancel the booking.") };
  }
}

// ---------------------------------------------------------------------------
// Helpers

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info, x-cron-secret",
  "access-control-allow-methods": "POST, OPTIONS",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "content-type": "application/json" } });
}

// The admin's "Pause all booking" switch: while on, nothing contacts the class site.
const PAUSED_MSG = "ClassClaim is paused right now. Please use the official schedule for now.";
let pausedCache: { at: number; value: boolean } | null = null;
async function bookingPaused() {
  if (pausedCache && Date.now() - pausedCache.at < 15e3) return pausedCache.value;
  const { data } = await db.from("app_settings").select("booking_paused").eq("id", 1).maybeSingle();
  pausedCache = { at: Date.now(), value: !!data?.booking_paused };
  return pausedCache.value;
}

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

async function currentUser(req: Request) {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) throw new HttpError(401, "Please sign in.");
  const { data, error } = await db.auth.getUser(jwt);
  if (error || !data.user) throw new HttpError(401, "Your sign-in expired. Please sign in again.");
  const { data: profile } = await db.from("profiles").select("*").eq("id", data.user.id).single();
  if (!profile) throw new HttpError(403, "No profile found for this account.");
  return profile as { id: string; email: string; full_name: string | null; is_admin: boolean; notify_email: boolean };
}

function fmtWhen(iso: string) {
  return new Date(iso).toLocaleString("en-US", {
    timeZone: Deno.env.get("SCHEDULE_TZ") ?? "America/Indiana/Indianapolis",
    weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

async function notify(to: string, subject: string, text: string) {
  if (!RESEND_API_KEY || !EMAIL_FROM) return;
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: EMAIL_FROM, to, subject, text: APP_URL ? `${text}\n\n${APP_URL}` : text }),
    });
  } catch (e) {
    console.error("email failed", e);
  }
}

const isEmail = (s: unknown): s is string => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

// ---------------------------------------------------------------------------
// Email links: signed, so a button in an email can act without signing in.

const enc = new TextEncoder();
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
let linkKey: Promise<CryptoKey> | null = null;
const getLinkKey = () => linkKey ??= crypto.subtle.importKey("raw", enc.encode("classclaim-email-links:" + SERVICE_KEY),
  { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

type LinkAction = "drop" | "stop" | "stop_morning" | "confirm" | "stop_confirm" | "book";
async function makeToken(u: string, a: LinkAction, s: number | null, expires: number) {
  const body = b64url(enc.encode(JSON.stringify({ u, a, s, x: Math.floor(expires / 1000) })));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await getLinkKey(), enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}
async function readToken(token: unknown) {
  const [body, sig] = typeof token === "string" ? token.split(".") : [];
  if (!body || !sig) throw new HttpError(400, "This link is incomplete.");
  const ok = await crypto.subtle.verify("HMAC", await getLinkKey(), unb64url(sig), enc.encode(body)).catch(() => false);
  if (!ok) throw new HttpError(400, "This link isn't valid.");
  const t = JSON.parse(new TextDecoder().decode(unb64url(body))) as { u: string; a: LinkAction; s: number | null; x: number };
  if (t.x * 1000 < Date.now()) throw new HttpError(410, "This link has expired.");
  const { data: who } = await db.from("profiles").select("*").eq("id", t.u).maybeSingle();
  if (!who) throw new HttpError(404, "That account no longer exists.");
  return { ...t, who: who as Profile & { daily_email: boolean } };
}

// What an email button will do (shown on a confirm page first, since mail apps sometimes open links on their own).
async function emailPeek(token: unknown) {
  const t = await readToken(token);
  if (t.a === "stop") return { action: "stop", email: t.who.email, already: !t.who.daily_email };
  if (t.a === "stop_morning") return { action: "stop_morning", email: t.who.email, already: !(t.who as { morning_email?: boolean }).morning_email };
  if (t.a === "stop_confirm") return { action: "stop_confirm", email: t.who.email, already: (t.who as { confirm_email?: boolean }).confirm_email === false };
  if (t.a === "confirm") {
    let q = db.from("rules").select("id,class_name,weekday,local_time,lapsed").eq("user_id", t.u).eq("active", true);
    if (t.s) q = q.eq("id", String(t.s));
    const { data: rules } = await q.order("weekday").order("local_time");
    return { action: "confirm", email: t.who.email, single: !!t.s,
      rules: (rules ?? []).map((r) => ({ id: r.id, name: r.class_name, when: ruleWhen(r), lapsed: r.lapsed })) };
  }
  if (t.a === "book") {
    const [{ data: c }, { data: r }] = await Promise.all([
      db.from("classes").select("name,starts_at,opens_at,instructor,room,booked,capacity,removed_at").eq("slot_id", t.s!).maybeSingle(),
      db.from("requests").select("status").eq("user_id", t.u).eq("slot_id", t.s!).maybeSingle(),
    ]);
    if (!c || c.removed_at) throw new HttpError(404, "That class is no longer on the schedule.");
    if (new Date(c.starts_at) <= new Date()) throw new HttpError(410, "That class has already started.");
    return { action: "book", name: c.name, when: fmtWhen(c.starts_at), instructor: c.instructor, room: c.room,
      status: r?.status ?? null, open: new Date(c.opens_at) <= new Date(), full: c.booked >= c.capacity };
  }
  const [{ data: c }, { data: r }] = await Promise.all([
    db.from("classes").select("name,starts_at,instructor,room").eq("slot_id", t.s!).maybeSingle(),
    db.from("requests").select("status").eq("user_id", t.u).eq("slot_id", t.s!).maybeSingle(),
  ]);
  if (!c) throw new HttpError(404, "That class is no longer on the schedule.");
  return { action: "drop", name: c.name, when: fmtWhen(c.starts_at), instructor: c.instructor, room: c.room, status: r?.status ?? null };
}

async function emailApply(token: unknown) {
  const t = await readToken(token);
  if (t.a === "stop_confirm") {
    await db.from("profiles").update({ confirm_email: false }).eq("id", t.u);
    return { done: "stopped" };
  }
  if (t.a === "confirm") {
    const { data, error } = await db.rpc("confirm_rules_for", { uid: t.u, rule_ids: t.s ? [String(t.s)] : null });
    if (error) throw new HttpError(500, error.message);
    return { done: "confirmed", count: data };
  }
  if (t.a === "stop" || t.a === "stop_morning") {
    await db.from("profiles").update(t.a === "stop" ? { daily_email: false } : { morning_email: false }).eq("id", t.u);
    return { done: "stopped" };
  }
  if (t.a === "book") return await requestClass(t.who, t.s!, true);
  return await cancelClass(t.who, t.s!, "link");
}

// ---------------------------------------------------------------------------
// Evening summary: tomorrow's classes, each with a button to drop it.

const TZ = Deno.env.get("SCHEDULE_TZ") ?? "America/Indiana/Indianapolis";
const DIGEST_HOUR = 19; // 7 PM local: tomorrow's classes
const MORNING_HOUR = 5; // 5 AM local (earliest classes start 5:30): today's classes
const localParts = (d = new Date()) => Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
}).formatToParts(d).map((p) => [p.type, p.value]));
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const timeOnly = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" });

async function sendEmail(to: string, subject: string, html: string, text: string, unsubscribe?: string) {
  if (!RESEND_API_KEY || !EMAIL_FROM) throw new HttpError(503, "Email isn't set up yet (RESEND_API_KEY / EMAIL_FROM).");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: EMAIL_FROM, to, subject, html, text, ...(unsubscribe ? { headers: { "List-Unsubscribe": `<${unsubscribe}>` } } : {}) }),
  });
  if (!res.ok) throw new HttpError(502, `Email failed: ${await res.text()}`);
}

type Kind = "evening" | "morning";
async function digestFor(p: Profile & { daily_email: boolean }, tomorrow: string, opts: { always?: boolean; kind?: Kind } = {}) {
  const morning = opts.kind === "morning";
  const when = morning ? "today" : "tomorrow";
  // Pick up anything booked directly on the class site first.
  await linkAccount(p).catch(() => null);
  const { data: reqs } = await db.from("requests").select("slot_id,status,stand_in_for").eq("user_id", p.id)
    .in("status", ["booked", "waitlisted", "scheduled", "in_progress"]);
  const ids = (reqs ?? []).map((r) => r.slot_id);
  const { data: classes } = await db.from("classes").select("slot_id,name,starts_at,ends_at,instructor,room,local_date,removed_at")
    .in("slot_id", ids.length ? ids : [-1]).eq("local_date", tomorrow).is("removed_at", null).order("starts_at");
  const since = new Date(Date.now() - 24 * 3600e3).toISOString();
  const { data: changes } = await db.from("class_changes").select("slot_id,kind,old_value,new_value,class_name,starts_at")
    .in("slot_id", ids.length ? ids : [-1]).gte("detected_at", since);
  // New badges not yet mentioned in an email (evening only; at most a week old).
  const { data: newBadges } = morning ? { data: [] } : await db.from("badge_awards").select("badge,level,title,detail")
    .eq("user_id", p.id).eq("quiet", false).is("emailed_at", null).gte("awarded_at", new Date(Date.now() - 7 * 86400e3).toISOString());
  const badgeLines = (newBadges ?? []).filter((a) => !(newBadges ?? []).some((o) => o.badge === a.badge && o.level > a.level));
  // Sunday mornings also look back on last week, even with no classes today.
  const wk = morning && new Date(tomorrow + "T12:00:00Z").getUTCDay() === 0 ? await weekRecap(p.id, new Date()).catch(() => null) : null;
  const recap = wk && wk.count > 0 ? wk : null;
  if (!opts.always && !classes?.length && !changes?.length && !badgeLines.length && !recap) return false;

  const statusOf = new Map((reqs ?? []).map((r) => [r.slot_id, r.status]));
  const standInFor = new Map((reqs ?? []).filter((r) => r.stand_in_for).map((r) => [r.slot_id, r.stand_in_for as string]));
  const label: Record<string, string> = { booked: "Booked", waitlisted: "Waitlisted", scheduled: "On AutoBook", in_progress: "Booking now" };
  const day = new Date(tomorrow + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });
  const stop = `${APP_URL}#/email/${await makeToken(p.id, morning ? "stop_morning" : "stop", null, Date.now() + 120 * 86400e3)}`;
  const rows: string[] = [], lines: string[] = [];
  for (const c of classes ?? []) {
    const st = statusOf.get(c.slot_id) ?? "booked";
    const drop = `${APP_URL}#/email/${await makeToken(p.id, "drop", c.slot_id, new Date(c.starts_at).getTime())}`;
    const btn = st === "scheduled" ? "Skip this one" : "Can't make it";
    rows.push(`<tr><td style="padding:12px 0;border-top:1px solid #e3e5ea;vertical-align:top;width:84px;font-weight:700;color:#16181d">${esc(timeOnly(c.starts_at))}</td>
      <td style="padding:12px 8px;border-top:1px solid #e3e5ea;vertical-align:top"><div style="font-weight:700;color:#16181d;font-size:15px">${esc(c.name)}</div>
      <div style="color:#4a4f59;font-size:13px">${esc([c.instructor, c.room].filter(Boolean).join(" · "))}</div>
      ${standInFor.has(c.slot_id) ? `<div style="color:#4a4f59;font-size:12px;margin-top:2px">In place of your weekly ${esc(standInFor.get(c.slot_id))} (same time and room)</div>` : ""}
      <div style="color:${st === "booked" ? "#1f8a4c" : st === "waitlisted" ? "#a86500" : "#3b5bdb"};font-size:12px;font-weight:700;margin-top:3px">${label[st] ?? st}</div></td>
      <td style="padding:12px 0;border-top:1px solid #e3e5ea;vertical-align:top;text-align:right"><a href="${drop}" style="display:inline-block;padding:7px 11px;border:1px solid #d0d4dc;border-radius:8px;color:#c9303e;font-size:13px;font-weight:600;text-decoration:none;white-space:nowrap">${btn}</a></td></tr>`);
    lines.push(`${timeOnly(c.starts_at)}  ${c.name} (${label[st] ?? st})${standInFor.has(c.slot_id) ? `, in place of your weekly ${standInFor.get(c.slot_id)}` : ""}\n  ${btn}: ${drop}`);
  }
  const changeText = (changes ?? []).map((ch) => ch.kind === "removed" ? `${ch.class_name} on ${fmtWhen(ch.starts_at)} was cancelled.`
    : ch.kind === "time" ? `${ch.class_name} moved: ${ch.old_value} → ${ch.new_value}.`
    : `${ch.class_name} on ${fmtWhen(ch.starts_at)}: ${ch.kind} changed from ${ch.old_value ?? "—"} to ${ch.new_value ?? "—"}.`);
  const first = p.full_name?.split(" ")[0];
  // The coach's line for today (morning email only).
  const cl = morning ? await coachLineFor(p.id) : null;
  const coachHtml = cl ? `<div style="margin:4px 0 18px;padding:12px 14px;background:#f3f5fb;border-radius:10px">
      <div style="font-size:16px;font-weight:600;color:#16181d;line-height:1.4">${esc(cl.line)}</div>
      ${cl.more ? `<div style="font-size:14px;color:#4a4f59;line-height:1.5;margin-top:4px">${esc(cl.more)}</div>` : ""}
      ${cl.heads_up ? `<div style="font-size:14px;color:#a86500;line-height:1.5;margin-top:6px">${esc(cl.heads_up)}</div>` : ""}
      ${cl.suggestion ? `<div style="font-size:14px;color:#4a4f59;line-height:1.5;margin-top:6px">${esc(cl.suggestion)} <a href="${APP_URL}#/plan" style="color:#3b5bdb;font-weight:600;text-decoration:none">See it</a></div>` : ""}
    </div>` : "";
  const recapBits = recap ? [`${recap.count} class${recap.count === 1 ? "" : "es"}`, `${recap.streak}-week streak`,
    ...(recap.badges.length ? [`${recap.badges.length === 1 ? "new badge" : "new badges"}: ${recap.badges.join(", ")}`] : [])] : [];
  const recapHtml = recap ? `<p style="margin:0 0 16px;font-size:14px;color:#4a4f59"><b style="color:#16181d">Last week</b> (${esc(recap.label)}): ${esc(recapBits.join(" · "))}</p>` : "";
  const coachText = cl ? [cl.line, cl.more, cl.heads_up, cl.suggestion].filter(Boolean).join(" ") + "\n\n" : "";
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:8px 4px;color:#16181d">
    <table role="presentation" style="border-collapse:collapse;margin:0 0 14px"><tr>
      <td style="padding:0 10px 0 0;vertical-align:middle"><a href="${APP_URL}"><img src="${APP_URL.replace(/\/?$/, "/")}icons/icon-192.png" width="36" height="36" alt="ClassClaim" style="display:block;border:0;border-radius:8px" /></a></td>
      <td style="vertical-align:middle;font-size:18px;font-weight:700;color:#16181d">ClassClaim</td></tr></table>
    <p style="font-size:15px">${first ? `Hi ${esc(first)},` : "Hi,"} here's what you have ${when}, <b>${esc(day)}</b>.</p>
    ${coachHtml}
    ${recapHtml}
    ${rows.length ? `<table style="width:100%;border-collapse:collapse">${rows.join("")}</table>` : `<p style="color:#4a4f59">Nothing on your schedule for ${when}.</p>`}
    ${changeText.length ? `<p style="margin-top:18px;font-weight:700">Changes to your classes</p><ul style="color:#4a4f59;padding-left:18px">${changeText.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}
    ${badgeLines.length ? `<p style="margin-top:18px;font-weight:700">New badge${badgeLines.length === 1 ? "" : "s"}</p><ul style="color:#4a4f59;padding-left:18px">${badgeLines.map((a) => `<li><b style="color:#16181d">${esc(a.title)}</b>: ${esc(a.detail)}</li>`).join("")}</ul><p style="margin:6px 0 0"><a href="${APP_URL}#/badges" style="color:#3b5bdb;font-weight:600;text-decoration:none">See your badges</a></p>` : ""}
    <p style="margin-top:22px"><a href="${APP_URL}" style="color:#3b5bdb;font-weight:600;text-decoration:none">Open ClassClaim</a></p>
    <p style="color:#8b909b;font-size:12px;margin-top:26px">${morning ? `You get this each morning you have classes that day${recap ? ", and on Sundays with a look back at your week" : ""}.` : "You get this each evening you have classes the next day."} <a href="${stop}" style="color:#8b909b">Stop these emails</a></p></div>`;
  const text = `${coachText}${recap ? `Last week (${recap.label}): ${recapBits.join(", ")}\n\n` : ""}Here's what you have ${when}, ${day}.\n\n${lines.join("\n\n") || `Nothing on your schedule for ${when}.`}` +
    `${changeText.length ? `\n\nChanges:\n- ${changeText.join("\n- ")}` : ""}` +
    `${badgeLines.length ? `\n\nNew badges:\n- ${badgeLines.map((a) => `${a.title}: ${a.detail}`).join("\n- ")}\nSee your badges: ${APP_URL}#/badges` : ""}` +
    `\n\nOpen ClassClaim: ${APP_URL}\nStop these emails: ${stop}`;
  const count = classes?.length ?? 0;
  await sendEmail(p.email, count ? `${morning ? "Today" : "Tomorrow"}: ${count} class${count === 1 ? "" : "es"}`
    : recap ? "Your week at the Monon Center"
    : badgeLines.length ? `New badge${badgeLines.length === 1 ? "" : "s"}: ${badgeLines.map((a) => a.title).join(", ")}` : "Your ClassClaim summary", html, text, stop);
  if (newBadges?.length) {
    await db.from("badge_awards").update({ emailed_at: new Date().toISOString() }).eq("user_id", p.id).is("emailed_at", null);
  }
  return true;
}

const localDay = (offset = 0) => {
  const now = localParts();
  const t = new Date(`${now.year}-${now.month}-${now.day}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + offset);
  return t.toISOString().slice(0, 10);
};

async function digest() {
  const checkin = await checkins().catch((e) => { console.error("check-ins failed", e); return { error: String(e) }; });
  const badges = await badgeCheck().catch((e) => { console.error("badge check failed", e); return { error: String(e) }; });
  const limits = await offerLimitSpots().catch((e) => { console.error("limit offers failed", e); return { error: String(e) }; });
  const coached = await coach().catch((e) => { console.error("coach failed", e); return { error: String(e) }; });
  const streakSaved = await streakSaver().catch((e) => { console.error("streak saver failed", e); return { error: String(e) }; });
  return { checkin, badges, limits, coached, streakSaved, ...(await emailDigest()) };
}

// ---------------------------------------------------------------------------
// Streak saver (0020): Saturday is the last day of a streak week. At 7 AM, members with a streak of
// 2+ weeks who are exactly one class short (counting what they've booked) get one push naming a class
// with room today. At most once a day; most weeks no one gets it.

const STREAK_HOUR = 7;
const STREAK_MIN = 2;

type SaverClass = { slot_id: number; name: string; instructor: string | null; starts_at: string; capacity: number | null; booked: number | null;
  weekday: number; local_time: string };

// The class to point them to: room left, starts in an hour or more, booking open, not hidden by them,
// preferring classes they've taken before.
async function saverPick(userId: string, today: SaverClass[], taken: Set<string>) {
  const [{ data: mine }, { data: skips }] = await Promise.all([
    db.from("requests").select("slot_id").eq("user_id", userId).in("slot_id", today.length ? today.map((c) => c.slot_id) : [-1]),
    db.from("coach_skips").select("kind,class_name,weekday,local_time").eq("user_id", userId),
  ]);
  const have = new Set((mine ?? []).map((r) => r.slot_id));
  const hidden = (c: SaverClass) => (skips ?? []).some((k) => k.kind === "class"
    ? (k.class_name ?? "").trim().toLowerCase() === c.name.trim().toLowerCase() : k.weekday === c.weekday && k.local_time === c.local_time);
  const ok = today.filter((c) => !have.has(c.slot_id) && !hidden(c));
  return ok.find((c) => taken.has(c.name.trim().toLowerCase())) ?? ok[0] ?? null;
}

function saverMessage(weeks: number, c: SaverClass) {
  const left = (c.capacity ?? 0) - (c.booked ?? 0);
  return {
    title: `Keep your ${weeks}-week streak going`,
    body: `One class today does it. ${c.name} at ${timeOnly(c.starts_at)}${c.instructor ? ` with ${c.instructor}` : ""} has ${left} spot${left === 1 ? "" : "s"} left.`,
    url: `${APP_URL}#/schedule`,
  };
}

async function saverClasses(now: Date) {
  const { data, error } = await db.from("classes").select("slot_id,name,instructor,starts_at,capacity,booked,weekday,local_time")
    .eq("local_date", localDay(0)).is("removed_at", null).lte("opens_at", now.toISOString())
    .gt("starts_at", new Date(now.getTime() + 60 * 60e3).toISOString()).order("starts_at");
  if (error) throw error;
  return ((data ?? []) as SaverClass[]).filter((c) => (c.booked ?? 0) < (c.capacity ?? 0));
}

async function streakSaver() {
  const now = new Date();
  const parts = localParts(now);
  const saturday = new Date(`${localDay(0)}T12:00:00Z`).getUTCDay() === 6;
  if (!saturday || Number(parts.hour) !== STREAK_HOUR) return { skipped: `only Saturdays at ${STREAK_HOUR}:00` };
  const today = localDay(0);
  const classes = await saverClasses(now);
  if (!classes.length) return { sent: 0, note: "no classes with room today" };
  const { data: subs } = await db.from("push_subscriptions").select("user_id");
  const ids = [...new Set((subs ?? []).map((x) => x.user_id))];
  const { data: people } = await db.from("profiles").select("id,last_streak_push_on").in("id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]);
  let sent = 0, checked = 0;
  for (const p of people ?? []) {
    if (p.last_streak_push_on && p.last_streak_push_on >= today) continue;
    checked++;
    try {
      const { data: history } = await db.rpc("class_history_for", { uid: p.id });
      const { streak } = computeBadges(history ?? [], { now, formats: BADGE_FORMATS, classDays: await classDays() }) as
        { streak: { current: number; goal: number; thisWeek: number; plannedThisWeek: number; safe: boolean } };
      if (streak.current < STREAK_MIN || streak.safe || streak.goal - streak.thisWeek - streak.plannedThisWeek !== 1) continue;
      const taken = new Set(((history ?? []) as { n: string }[]).map((h) => h.n.trim().toLowerCase()));
      const c = await saverPick(p.id, classes, taken);
      if (!c) continue;
      await db.from("profiles").update({ last_streak_push_on: today }).eq("id", p.id);
      if (await pushTo(p.id, { ...saverMessage(streak.current, c), tag: `streak-${today}` })) sent++;
    } catch (e) {
      console.error("streak saver failed for", p.id, e);
    }
  }
  return { sent, checked };
}

// Admin: send yourself a sample streak saver now, using a real class from today (or the next one with room).
async function streakTest(me: Profile & { is_admin?: boolean }) {
  if (!me.is_admin) throw new HttpError(403, "Only the admin can send a test.");
  const now = new Date();
  let c: SaverClass | null = (await saverClasses(now))[0] ?? null;
  if (!c) {
    const { data } = await db.from("classes").select("slot_id,name,instructor,starts_at,capacity,booked,weekday,local_time")
      .is("removed_at", null).gt("starts_at", now.toISOString()).order("starts_at").limit(1).maybeSingle();
    c = data as SaverClass | null;
  }
  if (!c) throw new HttpError(404, "No upcoming class to use for the test.");
  const { data: history } = await db.rpc("class_history_for", { uid: me.id });
  const { streak } = computeBadges(history ?? [], { now, formats: BADGE_FORMATS, classDays: await classDays() }) as { streak: { current: number } };
  const sent = await pushTo(me.id, { ...saverMessage(Math.max(streak.current, STREAK_MIN), c), tag: `streak-test-${Date.now()}` });
  return { sent, class: c.name };
}

// ---------------------------------------------------------------------------
// AI coach (0016, 0018): one personal line a day at the top of My classes and in the morning email,
// written by Claude Haiku from the member's classes, streak and badges, with an occasional class suggestion.
// Rewritten each day, and again when something they'd notice changes.
// Needs the ANTHROPIC_API_KEY secret; the admin can turn it off in Settings.

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const COACH_MODEL = "claude-haiku-5-5";
const FORMAT_NAMES: Record<number, string> = { 1: "cardio", 2: "mind/body", 4: "strength", 10: "aqua", 14: "seniors" };
const SENIORS = 14; // classes meant for older adults: only brought up with members who already take them
const SUGGEST_EVERY_DAYS = 6; // a class suggestion at most about once a week

const COACH_SYSTEM = `You are the coach in ClassClaim, an app that books group fitness classes at the Monon Community Center (Carmel, Indiana) for its members. Each day you write one short, personal line that sits at the top of the member's "My classes" page and in their morning email.

The line should make the app feel like it knows them: notice what they've been doing and encourage them. Good things to notice:
- their weekly streak (weeks in a row with the goal number of classes, Sunday to Saturday): how long it is, or how close this week is to keeping it going
- a badge they're close to earning, or one they just earned
- a pattern in what they take (a regular class, a favorite instructor, early mornings, a nice mix)
- what's coming up for them today or this week

Write it like a friendly front-desk regular who knows them, not a fitness app. Warm, plain, specific to them. No emoji, no exclamation marks, no hype words ("crush", "beast", "smash"), no guilt. "line" is one sentence under 90 characters. "more" is an optional second sentence under 150 characters that adds a specific detail; use null if the line says enough.

On Sundays you're given a recap of their last week (Sunday to Saturday). That day, the line looks back on it (what they did, the streak, any badge), and "more" can look ahead to the new week.

Two optional extras, both usually null:
- heads_up: only for something they need to know about a class they're booked for or have on AutoBook (the app's name for weekly booking; always write it as one word, AutoBook): it was removed from the schedule (point to the closest alternative with room), or it's a substitute or renamed class. One sentence. Set heads_up_slot to the #number of the class it's about, or null.
- suggestion: only when you're told a suggestion is allowed, and only if one class in the schedule clearly fits them (same instructor or type as what they like, a time they're free, or it would help a badge or streak they're close to). One sentence with the reason. Set suggestion_slot to its #number. Most days, leave it null.

Rules:
- Only mention classes that are in the schedule list or their own classes. Never write the #numbers in your text; they are only for the _slot fields.
- "Now" tells you the day and time. Name other days by weekday.
- Be fair to other members: suggest only classes with open spots, never a full class or its waitlist.
- Seniors classes are meant for older adults. Unless you're told the member takes them, never suggest or mention one, not even for a badge, a streak or as an alternative. Never comment on anyone's age.
- No medical, injury, diet, weight or body comments.
- Use their first name at most once, and not every day.
- Don't repeat yourself: you're shown your last few lines to them. Pick a different angle and different opening words.
- "Cancelled" is only for a class itself being called off. If a member gave up their spot, say they "unbooked", never that they cancelled.
- Only say "welcome" if you're told they're new.
- Badge names are in title case in the app; use them as given.`;

const COACH_SCHEMA = {
  type: "object",
  properties: {
    line: { type: "string" },
    more: { type: ["string", "null"] },
    heads_up: { type: ["string", "null"] },
    heads_up_slot: { type: ["integer", "null"] },
    suggestion: { type: ["string", "null"] },
    suggestion_slot: { type: ["integer", "null"] },
  },
  required: ["line", "more", "heads_up", "heads_up_slot", "suggestion", "suggestion_slot"],
  additionalProperties: false,
} as const;

// Saved in coach_notes.notes (one object): what the app and the morning email show.
type CoachLine = { line: string; more: string | null; heads_up: string | null; heads_up_slot: number | null; suggestion: string | null; suggestion_slot: number | null };
type CoachClass = { slot_id: number; name: string; instructor: string | null; format: number | null; capacity: number | null; booked: number | null;
  waitlist: number | null; starts_at: string; ends_at: string; opens_at: string; weekday: number; local_time: string; removed_at: string | null };
type CoachReq = { user_id: string; slot_id: number; status: string; rule_id: string | null; stand_in_for: string | null; cls: CoachClass | null };
type BadgeFull = BadgeInfo & { desc: string; earned: boolean; progress?: { have: number; need: number; text: string } };

const coachWhen = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const shortName = (s: string) => (s.length > 60 ? s.slice(0, 57) + "..." : s);
// "Sun, Dec 20, 9:30 AM-10:45 AM": with the end time, so the coach can tell when classes overlap.
const coachSpan = (c: { starts_at: string; ends_at: string }) => `${coachWhen(c.starts_at)}-${timeOnly(c.ends_at)}`;
const clip = (s: unknown, n: number) => (typeof s === "string" && s.trim() ? s.trim().slice(0, n) : null);

async function sha(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Everything the coach needs for one run, loaded once and shared by every member.
async function coachContext() {
  const now = new Date();
  const { data: sched, error } = await db.from("classes")
    .select("slot_id,name,instructor,format,capacity,booked,waitlist,starts_at,ends_at,opens_at,weekday,local_time,removed_at")
    .is("removed_at", null).gt("starts_at", now.toISOString())
    .lt("starts_at", new Date(now.getTime() + 6 * 86400e3).toISOString()).order("starts_at").limit(400);
  if (error) throw error;
  const schedule = (sched ?? []) as CoachClass[];
  const lines = schedule.map((c) => {
    const open = new Date(c.opens_at) <= now;
    const room = !open ? `opens ${coachWhen(c.opens_at)}`
      : (c.booked ?? 0) >= (c.capacity ?? 0) ? `full${c.waitlist ? `, ${c.waitlist} waiting` : ""}` : `${(c.capacity ?? 0) - (c.booked ?? 0)} spots left`;
    return `#${c.slot_id} ${coachSpan(c)} | ${shortName(c.name)} | ${c.instructor || "no instructor listed"} | ${FORMAT_NAMES[c.format ?? 0] ?? "other"} | ${room}`;
  });
  const scheduleText = `Schedule (next 6 days):\n${lines.join("\n")}`;
  return { now, schedule, scheduleText, byId: new Map(schedule.map((c) => [c.slot_id, c])) };
}

const NEW_MEMBER_DAYS = 7;
const LINE_MAX = 100, MORE_MAX = 170;
const isSunday = (d: Date) => new Date(`${localDayOf(d)}T12:00:00Z`).getUTCDay() === 0;
const localDayOf = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const shiftDay = (ymd: string, n: number) => { const t = new Date(`${ymd}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

// What's wrong with a coach line, in words the model can act on. Empty when it's fine.
function coachProblems(o: CoachLine, isNew: boolean) {
  const out: string[] = [];
  if (o.line.length > LINE_MAX) out.push(`"line" is ${o.line.length} characters; keep it under 90.`);
  if (o.more && o.more.length > MORE_MAX) out.push(`"more" is ${o.more.length} characters; keep it under 150.`);
  if (!isNew && /\bwelcome\b/i.test(`${o.line} ${o.more ?? ""}`)) out.push("They aren't new, so don't welcome them.");
  if (/!/.test(`${o.line} ${o.more ?? ""}`)) out.push("No exclamation marks.");
  return out;
}

// Last week (Sunday to Saturday) for one member: used by the Sunday coach line and the Sunday morning email.
type Recap = { label: string; count: number; names: string[]; streak: number; badges: string[] };
async function weekRecap(userId: string, now: Date, history?: unknown[]): Promise<Recap | null> {
  const hist = (history ?? (await db.rpc("class_history_for", { uid: userId })).data ?? []) as { st: string; s: string; d: string; n: string }[];
  const today = localDayOf(now);
  const from = shiftDay(today, -7);
  const done = hist.filter((h) => h.st === "booked" && h.d >= from && h.d < today && new Date(h.s) <= now);
  const { streak } = computeBadges(hist, { now, formats: BADGE_FORMATS, classDays: await classDays() }) as { streak: { current: number } };
  const { data: awards } = await db.from("badge_awards").select("badge,level,title").eq("user_id", userId).eq("quiet", false)
    .gte("awarded_at", `${from}T00:00:00Z`);
  const top = (awards ?? []).filter((a) => !(awards ?? []).some((b) => b.badge === a.badge && b.level > a.level));
  const names = [...new Set(done.map((h) => h.n.trim()))].slice(0, 4);
  const fmt = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
  return { label: `${fmt(from)} to ${fmt(shiftDay(today, -1))}`, count: done.length, names, streak: streak.current, badges: top.map((a) => a.title) };
}

async function coachFor(p: { id: string; full_name: string | null; coach_goals: string[] | null; created_at: string | null }, ctx: Awaited<ReturnType<typeof coachContext>>,
  opts: { force?: boolean } = {}) {
  const since = new Date(ctx.now.getTime() - 75 * 86400e3).toISOString();
  const [{ data: reqs }, { data: rules }, { data: prev }, { data: skipRows }, { data: history }, { data: recentAwards }] = await Promise.all([
    db.from("requests").select("user_id,slot_id,status,rule_id,stand_in_for,cls:classes(slot_id,name,instructor,format,capacity,booked,waitlist,starts_at,ends_at,opens_at,weekday,local_time,removed_at)")
      .eq("user_id", p.id).gte("created_at", since),
    db.from("rules").select("class_name,weekday,local_time,active,lapsed").eq("user_id", p.id),
    db.from("coach_notes").select("basis,generated_at,last_suggested_at,recent_lines").eq("user_id", p.id).maybeSingle(),
    db.from("coach_skips").select("kind,class_name,weekday,local_time").eq("user_id", p.id).order("created_at"),
    db.rpc("class_history_for", { uid: p.id }),
    db.from("badge_awards").select("title,detail,awarded_at").eq("user_id", p.id).eq("quiet", false)
      .gte("awarded_at", new Date(ctx.now.getTime() - 3 * 86400e3).toISOString()),
  ]);
  // "Not for me": classes the member hid, by name or by day and time.
  const skips = (skipRows ?? []) as { kind: string; class_name: string | null; weekday: number | null; local_time: string | null }[];
  const skipped = (c: { name: string; weekday: number; local_time: string }) => skips.some((k) => k.kind === "class"
    ? (k.class_name ?? "").trim().toLowerCase() === c.name.trim().toLowerCase()
    : k.weekday === c.weekday && k.local_time === c.local_time);
  const all = ((reqs ?? []) as unknown as CoachReq[]).filter((r) => r.cls);
  const nowIso = ctx.now.toISOString();
  const upcoming = all.filter((r) => r.cls!.starts_at > nowIso && ["scheduled", "in_progress", "booked", "waitlisted", "class_removed"].includes(r.status))
    .sort((a, b) => a.cls!.starts_at.localeCompare(b.cls!.starts_at));
  const past = all.filter((r) => r.cls!.starts_at <= nowIso && ["booked", "cancelled"].includes(r.status)
    && !r.cls!.removed_at); // a class that was called off was neither attended nor given up

  // Streak and badges, by the app's own rules.
  const { streak, badges } = computeBadges(history ?? [], { now: ctx.now, formats: BADGE_FORMATS, classDays: await classDays() }) as
    { streak: { current: number; best: number; goal: number; thisWeek: number; plannedThisWeek: number; safe: boolean }; badges: BadgeFull[] };
  const close = badges.filter((b) => b.progress && b.progress.need - b.progress.have <= Math.max(1, Math.ceil(b.progress.need * 0.3)))
    .sort((a, b) => (a.progress!.need - a.progress!.have) - (b.progress!.need - b.progress!.have)).slice(0, 4);

  // Seniors classes only come up for members who have taken one or have one coming up.
  const takesSeniors = upcoming.some((r) => r.cls!.format === SENIORS)
    || ((history ?? []) as { f: number | null; st: string }[]).some((h) => h.f === SENIORS && h.st !== "cancelled");

  // A suggestion is allowed about once a week.
  const suggestOk = !prev?.last_suggested_at || ctx.now.getTime() - new Date(prev.last_suggested_at).getTime() > SUGGEST_EVERY_DAYS * 86400e3;
  const recent = ((prev?.recent_lines ?? []) as string[]).slice(0, 5);
  // "Welcome" once: new this week, and not already welcomed.
  const isNew = !!p.created_at && ctx.now.getTime() - new Date(p.created_at).getTime() < NEW_MEMBER_DAYS * 86400e3
    && !recent.some((l) => /\bwelcome\b/i.test(l));
  const recap = isSunday(ctx.now) ? await weekRecap(p.id, ctx.now, history ?? []) : null;

  // A new line each day, and again when something they'd notice changes.
  const group = (r: CoachReq) => (r.status === "class_removed" || r.cls!.removed_at ? "x" : r.status === "waitlisted" ? "w" : "b");
  const today = `${localParts(ctx.now).year}-${localParts(ctx.now).month}-${localParts(ctx.now).day}`;
  const basis = await sha(JSON.stringify([2, today, upcoming.map((r) => [r.slot_id, group(r)]), rules ?? [], p.coach_goals ?? [], skips,
    streak.current, streak.thisWeek, (recentAwards ?? []).length]));
  if (!opts.force && prev?.basis === basis) return "unchanged";

  if (!upcoming.length && !past.length && !(rules ?? []).length && !(history ?? []).length) {
    const { error: e } = await db.from("coach_notes").upsert({ user_id: p.id, notes: [], basis, generated_at: nowIso, model: null });
    if (e) throw e;
    return "no data";
  }

  const first = (p.full_name ?? "").trim().split(/\s+/)[0] || "there";
  const byClass = new Map<string, { attended: number; unbooked: number }>();
  for (const r of past) {
    const c = r.cls!;
    const k = `${shortName(c.name)}, ${WEEKDAYS[c.weekday]} ${hhmmText(c.local_time)}, ${c.instructor || "no instructor"} (${FORMAT_NAMES[c.format ?? 0] ?? "other"})`;
    const e = byClass.get(k) ?? { attended: 0, unbooked: 0 };
    if (r.status === "booked") e.attended++; else e.unbooked++;
    byClass.set(k, e);
  }
  const member = [
    `Member: ${first}${isNew ? " (new to ClassClaim this week)" : ""}`,
    `Now: ${coachWhen(nowIso)}`,
    `Your last lines to them, newest first (don't repeat these angles or openings):\n${recent.map((l) => `- ${l}`).join("\n") || "- none yet"}`,
    ...(recap ? [`It's Sunday. Last week (${recap.label}): ${recap.count} class${recap.count === 1 ? "" : "es"}${recap.names.length ? ` (${recap.names.join(", ")})` : ""}; streak now ${recap.streak} week${recap.streak === 1 ? "" : "s"}; badges earned: ${recap.badges.join(", ") || "none"}.`] : []),
    `Takes seniors classes: ${takesSeniors ? "yes" : "no, so never suggest or mention one"}`,
    `Goals they picked: ${(p.coach_goals ?? []).join(", ") || "not given"}`,
    `Streak: ${streak.current} week${streak.current === 1 ? "" : "s"} in a row (best ever ${streak.best}). Goal is ${streak.goal} classes a week. This week so far: ${streak.thisWeek} done, ${streak.plannedThisWeek} more booked${streak.safe ? " (this week already counts)" : ""}.`,
    `Total classes taken: ${(history ?? []).filter((h: { st: string; s: string }) => h.st === "booked" && new Date(h.s) <= ctx.now).length}`,
    `Badges just earned: ${(recentAwards ?? []).map((a) => `${a.title} (${a.detail})`).join("; ") || "none in the last few days"}`,
    `Badges they're close to: ${close.map((b) => `${b.name}: ${b.desc} (${b.progress!.text})`).join("; ") || "none right now"}`,
    `Weekly AutoBook classes: ${(rules ?? []).map((r) => `${r.class_name}, ${WEEKDAYS[r.weekday]}s ${hhmmText(r.local_time)}${!r.active ? " (turned off)" : r.lapsed ? " (paused)" : ""}`).join("; ") || "none"}`,
    `Upcoming classes:\n${upcoming.map((r) => {
      const c = r.cls!;
      const st = r.status === "class_removed" || c.removed_at ? "REMOVED from the schedule"
        : r.status === "waitlisted" ? "on the waitlist" : r.status === "booked" ? "booked" : "on AutoBook, to be booked when booking opens";
      return `- #${c.slot_id} ${coachSpan(c)} ${shortName(c.name)} (${c.instructor || "no instructor"}): ${st}${r.stand_in_for ? `; listed in place of their weekly ${r.stand_in_for}` : ""}`;
    }).join("\n") || "none"}`,
    `Past classes (last ~10 weeks):\n${[...byClass].map(([k, e]) => `- ${k}: attended ${e.attended}${e.unbooked ? `, unbooked ${e.unbooked}` : ""}`).join("\n") || "none yet"}`,
    suggestOk
      ? `A class suggestion is allowed today, if one clearly fits. Never suggest: ${skips.map((k) => k.kind === "class" ? `${k.class_name} (any time)` : `anything on ${WEEKDAYS[k.weekday!]}s at ${hhmmText(k.local_time!)}`).join("; ") || "(nothing hidden)"}`
      : "No class suggestion today: suggestion must be null.",
  ].join("\n\n");

  const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
  const messages: { role: "user" | "assistant"; content: string }[] = [{ role: "user", content: member }];
  const usage = { input: 0, cached: 0, output: 0 };
  let o: CoachLine | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await anthropic.messages.parse({
      model: COACH_MODEL,
      max_tokens: 4000,
      output_config: { effort: "low", format: jsonSchemaOutputFormat(COACH_SCHEMA) },
      // The instructions and schedule are the same for everyone in a run, so they're cached.
      system: [{ type: "text", text: COACH_SYSTEM }, { type: "text", text: ctx.scheduleText, cache_control: { type: "ephemeral" } }],
      messages,
    });
    usage.input += (res.usage.input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0);
    usage.cached += res.usage.cache_read_input_tokens ?? 0;
    usage.output += res.usage.output_tokens ?? 0;
    if (res.stop_reason !== "end_turn" || !res.parsed_output || !clip(res.parsed_output.line, 300)) break;
    o = res.parsed_output as CoachLine;
    // House rules, checked in code; one chance to fix them.
    const problems = coachProblems(o, isNew);
    if (!problems.length) break;
    if (attempt === 0) {
      messages.push({ role: "assistant", content: JSON.stringify(o) }, { role: "user", content: `Please rewrite it: ${problems.join(" ")}` });
    }
  }
  await db.from("coach_runs").insert({ user_id: p.id, model: COACH_MODEL, input_tokens: usage.input, cache_read_tokens: usage.cached, output_tokens: usage.output })
    .then(({ error }) => { if (error) console.error("coach run log failed", error); });
  if (!o) {
    console.error("coach: no line", p.id);
    return "skipped";
  }
  // If it's still not right after a retry, tidy what we can.
  if (!isNew) {
    o.line = o.line.replace(/^\s*welcome( back)?,?\s+[^.,!]*[.,!]\s*/i, "");
    o.line = o.line.charAt(0).toUpperCase() + o.line.slice(1);
  }
  // The #numbers are for us, not for members.
  const noIds = (t: string | null) => t && t.replace(/,?\s*\(?#\d{4,}\)?/g, "").replace(/\s+([.,;])/g, "$1");
  o.line = noIds(o.line)!; o.more = noIds(o.more); o.heads_up = noIds(o.heads_up); o.suggestion = noIds(o.suggestion);
  const slot = (n: unknown) => (typeof n === "number" && ctx.byId.has(n) ? n : null);
  const out: CoachLine = {
    line: clip(o.line, 160)!, more: clip(o.more, 240),
    heads_up: clip(o.heads_up, 240), heads_up_slot: slot(o.heads_up_slot),
    suggestion: null, suggestion_slot: null,
  };
  // Suggestions only when allowed, only for a real class, never one they hid, and seniors classes only for those who take them.
  const sid = slot(o.suggestion_slot);
  if (suggestOk && clip(o.suggestion, 240) && sid != null && !skipped(ctx.byId.get(sid)!)
    && (takesSeniors || ctx.byId.get(sid)!.format !== SENIORS)) {
    out.suggestion = clip(o.suggestion, 240); out.suggestion_slot = sid;
  }
  const { error: saveErr } = await db.from("coach_notes").upsert({
    user_id: p.id, notes: [out], basis, generated_at: nowIso, model: COACH_MODEL,
    last_suggested_at: out.suggestion ? nowIso : prev?.last_suggested_at ?? null,
    recent_lines: [out.line, ...recent].slice(0, 5),
    input_tokens: usage.input + usage.cached, output_tokens: usage.output,
  });
  if (saveErr) throw saveErr;
  return out.suggestion ? "line + suggestion" : out.heads_up ? "line + heads-up" : "line";
}

// Today's coach line for a member, if the coach is on and wrote one today.
async function coachLineFor(userId: string): Promise<CoachLine | null> {
  if (!(await coachOn())) return null;
  const { data } = await db.from("coach_notes").select("notes,generated_at").eq("user_id", userId).maybeSingle();
  const n = (data?.notes as CoachLine[] | null)?.[0];
  if (!n?.line || !data?.generated_at) return null;
  const day = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(iso));
  return day(data.generated_at) === day(new Date().toISOString()) ? n : null;
}

// Admin: today's line for every member, and roughly what the coach has cost this month.
async function coachAdmin(me: { is_admin?: boolean }) {
  if (!me.is_admin) throw new HttpError(403, "Only the admin can see this.");
  const { data: rows, error } = await db.from("coach_notes").select("notes,generated_at,model,profiles(full_name)").order("generated_at", { ascending: false });
  if (error) throw error;
  const month = `${localDayOf(new Date()).slice(0, 7)}-01T00:00:00Z`;
  const { data: runs } = await db.from("coach_runs").select("input_tokens,cache_read_tokens,output_tokens").gte("at", month);
  const sum = (k: "input_tokens" | "cache_read_tokens" | "output_tokens") => (runs ?? []).reduce((a, r) => a + (r[k] ?? 0), 0);
  // Haiku 5.5: $0.10 per million input tokens, $0.01 cached, $0.50 output.
  const cost = (sum("input_tokens") * 0.10 + sum("cache_read_tokens") * 0.01 + sum("output_tokens") * 0.50) / 1e6;
  return {
    month: { runs: runs?.length ?? 0, cost: Math.round(cost * 100) / 100 },
    members: (rows ?? []).map((r) => ({
      name: (r.profiles as { full_name?: string } | null)?.full_name ?? "Member",
      generated_at: r.generated_at, ...(((r.notes as CoachLine[] | null) ?? [])[0] ?? {}),
    })),
  };
}

async function coachOn() {
  if (!ANTHROPIC_API_KEY) return false;
  const { data } = await db.from("app_settings").select("coach_enabled").eq("id", 1).maybeSingle();
  return data?.coach_enabled !== false;
}

async function coach() {
  if (!(await coachOn())) return { skipped: "coach is off or ANTHROPIC_API_KEY is not set" };
  const { data: people } = await db.from("profiles").select("id,full_name,coach_goals,created_at").not("linked_at", "is", null);
  const ctx = await coachContext();
  const out: Record<string, number> = {};
  const list = people ?? [];
  // A few at a time, so a run stays well inside the function's time limit.
  for (let i = 0; i < list.length; i += 5) {
    const results = await Promise.all(list.slice(i, i + 5).map((p) => coachFor(p, ctx).catch((e) => { console.error("coach failed for", p.id, e); return "error"; })));
    for (const r of results) out[r] = (out[r] ?? 0) + 1;
  }
  return out;
}

async function coachMe(me: { id: string }) {
  if (!(await coachOn())) throw new HttpError(503, "The coach is turned off right now.");
  const { data: p } = await db.from("profiles").select("id,full_name,coach_goals,created_at").eq("id", me.id).single();
  const { data: prev } = await db.from("coach_notes").select("generated_at").eq("user_id", me.id).maybeSingle();
  const force = !prev || Date.now() - new Date(prev.generated_at).getTime() > 60e3; // at most once a minute
  return { result: await coachFor(p!, await coachContext(), { force }) };
}

// ---------------------------------------------------------------------------
// Popular class limits (0015_popular_class_limits.sql): each hour, offer every freed weekly spot
// to the next person in line, held for them for 24 hours. A notification, or an email if no
// device takes it.

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const hhmmText = (t: string) => { const [h, m] = t.split(":").map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };

async function offerLimitSpots() {
  const { data: offers, error } = await db.rpc("offer_limit_spots");
  if (error) throw error;
  let pushed = 0, emailed = 0;
  for (const o of (offers ?? []) as { user_id: string; class_name: string; weekday: number; local_time: string; expires_at: string }[]) {
    const when = `${WEEKDAYS[o.weekday]}s at ${hhmmText(o.local_time)}`;
    const until = fmtWhen(o.expires_at);
    const url = `${APP_URL}#/plan`;
    const title = `A weekly spot opened: ${o.class_name}`;
    const ok = await pushTo(o.user_id, {
      title, body: `${when}. It's held for you until ${until}. Tap to put it on AutoBook.`, url, tag: `limit-${o.class_name}-${o.weekday}-${o.local_time}`,
    }).catch(() => 0);
    if (ok) { pushed++; continue; }
    const { data: p } = await db.from("profiles").select("*").eq("id", o.user_id).single();
    if (!p || !RESEND_API_KEY || !EMAIL_FROM) continue;
    const inner = `<p style="font-size:15px">A weekly AutoBook spot opened up in a popular class you're waiting for:</p>
      <p style="font-size:16px;margin:14px 0"><b>${esc(o.class_name)}</b><br><span style="color:#4a4f59;font-size:14px">${esc(when)}</span></p>
      <p style="font-size:15px">It's held for you until <b>${esc(until)}</b>. After that it goes to the next person in line.</p>
      <p style="margin:18px 0">${btn(url, "Put it on AutoBook", true)}</p>`;
    const footer = `You asked to be told when a weekly spot opens in this class. Popular classes keep some spots for people who book by hand.`;
    await sendEmail(p.email, title, emailShell(p as Profile, inner, footer),
      `A weekly AutoBook spot opened in ${o.class_name} (${when}). It's held for you until ${until}.\n\nSet it up: ${url}`)
      .then(() => emailed++).catch((e) => console.error("limit offer email failed", e));
  }
  return { offered: offers?.length ?? 0, pushed, emailed };
}

// ---------------------------------------------------------------------------
// Badges: checked every hour with the app's own rules. A notification for each new one, and a line
// in the next evening email. The first check for a member records what they already had, quietly.

const BADGE_FORMATS = { 1: { label: "Cardio" }, 2: { label: "Mind/Body" }, 4: { label: "Strength" }, 10: { label: "Aqua" }, 14: { label: "Seniors" } };
// Every date with classes on the schedule, so holiday closures don't break streaks (0022). Kept for 10 minutes.
let classDaysCache: { at: number; days: string[] | null } | null = null;
async function classDays(): Promise<string[] | null> {
  if (classDaysCache && Date.now() - classDaysCache.at < 10 * 60e3) return classDaysCache.days;
  const { data, error } = await db.rpc("class_days");
  classDaysCache = { at: Date.now(), days: error ? null : (data as string[]) };
  return classDaysCache.days;
}
type BadgeInfo = { id: string; emoji: string; name: string; level: number; levels: number; descs: string[]; earnedOn: string | null };

async function badgeCheck() {
  const { data: people } = await db.from("profiles").select("id,badges_started_at");
  let recorded = 0, announced = 0;
  for (const p of people ?? []) {
    try {
      const { data: history, error } = await db.rpc("class_history_for", { uid: p.id });
      if (error) throw error;
      const { badges } = computeBadges(history ?? [], { now: new Date(), formats: BADGE_FORMATS, classDays: await classDays() }) as { badges: BadgeInfo[] };
      const { data: have } = await db.from("badge_awards").select("badge,level").eq("user_id", p.id);
      const got = new Set((have ?? []).map((a) => `${a.badge}|${a.level}`));
      const quiet = !p.badges_started_at;
      const fresh = badges.flatMap((b) => Array.from({ length: b.level }, (_, i) => i + 1)
        .filter((l) => !got.has(`${b.id}|${l}`))
        .map((l) => ({
          user_id: p.id, badge: b.id, level: l, quiet,
          title: `${b.emoji} ${b.name}${b.levels > 1 ? ` (level ${l})` : ""}`,
          detail: b.descs[l - 1],
          earned_on: l === b.level ? b.earnedOn : null,
          emailed_at: quiet ? new Date().toISOString() : null,
        })));
      if (fresh.length) {
        const { error: e2 } = await db.from("badge_awards").insert(fresh);
        if (e2) throw e2;
        recorded += fresh.length;
      }
      if (quiet) {
        await db.from("profiles").update({ badges_started_at: new Date().toISOString() }).eq("id", p.id);
        continue;
      }
      // Mention only the highest new level of each badge.
      const top = fresh.filter((a) => !fresh.some((o) => o.badge === a.badge && o.level > a.level));
      if (!top.length) continue;
      const title = top.length === 1 ? `New badge: ${top[0].title}` : `${top.length} new badges!`;
      const body = top.length === 1 ? `${top[0].detail}. Nice work! Tap to see your badges.`
        : `${top.map((a) => a.title).join(", ")}. Tap to see them.`;
      await pushTo(p.id, { title, body, url: `${APP_URL}#/badges`, tag: `badges-${Date.now()}` })
        .catch((e) => console.error("badge push failed", e));
      announced++;
    } catch (e) {
      console.error("badge check failed", p.id, e);
    }
  }
  return { recorded, announced };
}

async function emailDigest() {
  const hour = Number(localParts().hour);
  const kind: Kind | null = hour === DIGEST_HOUR ? "evening" : hour === MORNING_HOUR ? "morning" : null;
  if (!kind) return { skipped: `only sends at ${MORNING_HOUR}:00 and ${DIGEST_HOUR}:00 local` };
  if (!RESEND_API_KEY || !EMAIL_FROM) return { skipped: "email not set up" };
  const today = localDay(0);
  const day = kind === "morning" ? today : localDay(1);
  const [flag, last] = kind === "morning" ? ["morning_email", "last_morning_on"] : ["daily_email", "last_digest_on"];
  const { data: people } = await db.from("profiles").select("*").eq(flag, true)
    .or(`${last}.is.null,${last}.lt.${today}`);
  let sent = 0;
  for (const p of people ?? []) {
    await db.from("profiles").update({ [last]: today }).eq("id", p.id); // at most once a day, even if sending fails
    try { if (await digestFor(p, day, { kind })) sent++; } catch (e) { console.error("digest failed", kind, p.id, e); }
  }
  return { kind, sent, checked: people?.length ?? 0 };
}

// Admin: send yourself tomorrow's summary right now (for testing).
async function digestTest(me: Profile & { is_admin: boolean; daily_email: boolean }, kind: unknown) {
  if (!me.is_admin) throw new HttpError(403, "Only the admin can send a test email.");
  if (kind === "checkin") {
    const { data: rules } = await db.from("rules").select("id,class_name,weekday,local_time").eq("user_id", me.id).eq("active", true).order("weekday");
    if (!rules?.length) throw new HttpError(400, "Add a weekly class first, so the test has something to list.");
    await checkinNotice(me, rules.map((r) => ({ user_id: me.id, rule_id: r.id, ...r })), cycleInfo(true), true);
    return { sent: 1, to: me.email, kind: "checkin" };
  }
  const k: Kind = kind === "morning" ? "morning" : "evening";
  await digestFor(me, localDay(k === "morning" ? 0 : 1), { always: true, kind: k });
  return { sent: 1, to: me.email, kind: k };
}

// ---------------------------------------------------------------------------
// Push notifications (Web Push). The signing keys are made here on first use and kept in
// the private push_keys table, so there is nothing to configure by hand.

type PushMsg = { title: string; body: string; url?: string; tag?: string; actions?: { action: string; title: string; url?: string }[] };
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0; for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};
let vapid: Promise<{ publicKey: string; key: CryptoKey }> | null = null;
function getVapid() {
  return vapid ??= (async () => {
    let { data } = await db.from("push_keys").select("public_key,private_jwk").eq("id", 1).maybeSingle();
    if (!data) {
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
      const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      const pub = b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
      await db.from("push_keys").insert({ id: 1, public_key: pub, private_jwk: jwk }); // a race loses here and re-reads
      ({ data } = await db.from("push_keys").select("public_key,private_jwk").eq("id", 1).single());
    }
    const key = await crypto.subtle.importKey("jwk", data!.private_jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    return { publicKey: data!.public_key as string, key };
  })().catch((e) => { vapid = null; throw e; });
}

const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) =>
  new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info },
    await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), bytes * 8));

// Encrypts a message for one device (RFC 8291, aes128gcm). `local` and `salt` are only passed in tests.
async function encryptPush(p256dh: string, auth: string, payload: Uint8Array, local?: CryptoKeyPair, salt?: Uint8Array) {
  const uaPublic = unb64url(p256dh);
  local ??= await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  salt ??= crypto.getRandomValues(new Uint8Array(16));
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const theirs = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, local.privateKey, 256));
  const ikm = await hkdf(unb64url(auth), shared, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce },
    await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]), concat(payload, new Uint8Array([2]))));
  const header = new Uint8Array(21); header.set(salt); new DataView(header.buffer).setUint32(16, 4096); header[20] = asPublic.length;
  return concat(header, asPublic, sealed);
}

// Posts one message to one device's push service, signed with our VAPID key.
async function pushOne(sub: { endpoint: string; p256dh: string; auth: string }, msg: PushMsg) {
  const { publicKey, key } = await getVapid();
  const body = await encryptPush(sub.p256dh, sub.auth, enc.encode(JSON.stringify(msg)));

  const jwtHead = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const jwtBody = b64url(enc.encode(JSON.stringify({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: APP_URL.replace(/\/$/, "") })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${jwtHead}.${jwtBody}`)));
  return await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      authorization: `vapid t=${jwtHead}.${jwtBody}.${b64url(sig)}, k=${publicKey}`,
      "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "3600", urgency: "high",
    },
    body,
  });
}

// Sends to every device a person turned notifications on for; forgets devices that are gone.
async function pushTo(userId: string, msg: PushMsg) {
  const { data: subs } = await db.from("push_subscriptions").select("endpoint,p256dh,auth").eq("user_id", userId);
  let sent = 0;
  for (const s of subs ?? []) {
    try {
      const res = await pushOne(s, msg);
      await res.body?.cancel();
      if (res.status === 404 || res.status === 410) await db.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
      else if (res.ok) { sent++; await db.from("push_subscriptions").update({ last_ok_at: new Date().toISOString() }).eq("endpoint", s.endpoint); }
      else console.error("push refused", res.status, new URL(s.endpoint).host);
    } catch (e) {
      console.error("push failed", e);
    }
  }
  return sent;
}

async function pushSubscribe(me: Profile, sub: unknown, device: unknown, quiet = false) {
  const s = sub as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  if (typeof s?.endpoint !== "string" || !/^https:\/\//.test(s.endpoint) || !s.keys?.p256dh || !s.keys?.auth) {
    throw new HttpError(400, "This device didn't give a usable notification address.");
  }
  const { error } = await db.from("push_subscriptions").upsert({
    endpoint: s.endpoint, user_id: me.id, p256dh: s.keys.p256dh, auth: s.keys.auth,
    device: typeof device === "string" ? device.slice(0, 80) : null,
  }, { onConflict: "endpoint" });
  if (error) throw new HttpError(500, error.message);
  if (quiet) return { ok: true }; // the app re-checks in on each visit; only greet when switched on
  const sent = await pushTo(me.id, { title: "Notifications are on", body: "ClassClaim will let you know when classes are booked, and 30 minutes before each class.", tag: "welcome" });
  return { ok: true, sent };
}

async function pushUnsubscribe(me: Profile, endpoint: unknown) {
  if (typeof endpoint === "string") await db.from("push_subscriptions").delete().eq("user_id", me.id).eq("endpoint", endpoint);
  return { ok: true };
}

// The 30-minute heads-up, with a way to give the spot back.
async function reminderMsg(userId: string, c: { slot_id: number; name: string; starts_at: string; room?: string | null; instructor?: string | null }, status: string, test = false, justIn = false): Promise<PushMsg> {
  const drop = `${APP_URL}#/email/${await makeToken(userId, "drop", c.slot_id, new Date(c.starts_at).getTime())}`;
  const mins = Math.max(1, Math.round((new Date(c.starts_at).getTime() - Date.now()) / 60e3));
  const where = [c.room, c.instructor].filter(Boolean).join(" · ");
  const soon = test ? `${fmtWhen(c.starts_at)}` : mins >= 60 ? `at ${timeOnly(c.starts_at)}` : `in ${mins} minutes (${timeOnly(c.starts_at)})`;
  return {
    title: `${test ? "Test: " : ""}${c.name} starts ${soon}`,
    body: `${status === "waitlisted" ? "You're on the waitlist. " : justIn ? "You're off the waitlist and booked. " : ""}${where ? where + ". " : ""}Can't make it? Tap to give up your spot.`,
    url: drop, tag: `reminder-${c.slot_id}`,
    actions: [{ action: "drop", title: "Can't make it", url: drop }, { action: "ok", title: "I'm going" }],
  };
}

// A weekly class listed under another name this week (same day, time, room and category):
// ClassClaim books it in its place and tells the member, with a one-tap skip.
async function notifyStandIns() {
  const { data: fresh } = await db.from("requests").update({ stand_in_notified: true })
    .not("stand_in_for", "is", null).eq("stand_in_notified", false).in("status", ["scheduled", "in_progress", "booked", "waitlisted"])
    .select("user_id,slot_id,status,stand_in_for");
  if (!fresh?.length) return 0;
  const { data: classes } = await db.from("classes").select("slot_id,name,starts_at").in("slot_id", fresh.map((r) => r.slot_id));
  for (const r of fresh) {
    const c = classes?.find((x) => x.slot_id === r.slot_id);
    if (!c) continue;
    const skip = `${APP_URL}#/email/${await makeToken(r.user_id, "drop", c.slot_id, new Date(c.starts_at).getTime())}`;
    await pushTo(r.user_id, {
      title: `${r.stand_in_for} is listed as ${c.name}`,
      body: `${fmtWhen(c.starts_at)}: same time and room, so ClassClaim will book it like your weekly ${r.stand_in_for}. Not the same class? Tap to skip it.`,
      url: skip, tag: `standin-${c.slot_id}`,
      actions: [{ action: "skip", title: "Skip it", url: skip }, { action: "ok", title: "Keep it" }],
    }).catch(() => 0);
  }
  return fresh.length;
}

// A spot opened up: tell them right away, with an easy way to pass it on.
async function offWaitlist(userId: string, slotId: number) {
  const { data: c } = await db.from("classes").select("slot_id,name,starts_at,room,instructor,removed_at").eq("slot_id", slotId).single();
  if (!c || c.removed_at || new Date(c.starts_at) <= new Date()) return;
  const drop = `${APP_URL}#/email/${await makeToken(userId, "drop", slotId, new Date(c.starts_at).getTime())}`;
  const where = [c.room, c.instructor].filter(Boolean).join(" · ");
  await pushTo(userId, {
    title: `You're off the waitlist: ${c.name}`,
    body: `You're booked for ${fmtWhen(c.starts_at)}.${where ? ` ${where}.` : ""}`,
    url: `${APP_URL}#/plan`, tag: `booking-${slotId}`,
    actions: [{ action: "drop", title: "Can't make it", url: drop }, { action: "ok", title: "I'm going" }],
  });
}

const REMINDER_MINUTES = 30;
async function remind() {
  const now = Date.now();
  const { data: soon } = await db.from("classes").select("slot_id,name,starts_at,room,instructor").is("removed_at", null)
    .gt("starts_at", new Date(now + 10 * 60e3).toISOString()).lte("starts_at", new Date(now + REMINDER_MINUTES * 60e3).toISOString());
  if (!soon?.length) return 0;
  // Claim each reminder before sending, so it goes out once even if two jobs overlap.
  const { data: due } = await db.from("requests").update({ reminded_at: new Date().toISOString() })
    .in("slot_id", soon.map((c) => c.slot_id)).in("status", ["booked", "waitlisted"]).is("reminded_at", null)
    .select("id,user_id,slot_id,status");
  if (!due?.length) return 0;
  // Waitlists move a lot in the last hours, so check the class site first: the reminder must say what's true now.
  await refreshMembers(due.map((r) => r.user_id), 20e3, new Set(due.map((r) => r.slot_id)));
  const { data: latest } = await db.from("requests").select("id,status").in("id", due.map((r) => r.id));
  let sent = 0;
  for (const r of due) {
    const c = soon.find((x) => x.slot_id === r.slot_id)!;
    const status = latest?.find((x) => x.id === r.id)?.status ?? r.status;
    if (!["booked", "waitlisted"].includes(status)) continue; // gave up the spot on the class site
    sent += await pushTo(r.user_id, await reminderMsg(r.user_id, c, status, false, r.status === "waitlisted" && status === "booked")).catch(() => 0);
  }
  return sent;
}

// Bring these members in line with the class site. Never throws; gives up waiting after maxMs.
// quiet: classes whose reminder is about to go out, which mentions a new spot itself.
async function refreshMembers(ids: string[], maxMs: number, quiet?: Set<number>) {
  const { data: people } = await db.from("profiles").select("*").in("id", [...new Set(ids)]);
  const queue = [...(people ?? [])] as Profile[];
  let done = 0;
  const worker = async () => {
    for (let p = queue.shift(); p; p = queue.shift()) {
      try { await linkAccount(p, quiet); done++; } catch (e) { console.error("member check failed", p.id, e); }
    }
  };
  let timer: number | undefined;
  await Promise.race([Promise.all([1, 2, 3, 4].map(worker)), new Promise((ok) => { timer = setTimeout(ok, maxMs); })]);
  clearTimeout(timer);
  queue.length = 0; // out of time: start no more
  return done;
}

// Hourly: anyone on a waitlist may have got a spot since the last look. Not overnight, so no one's
// phone buzzes at 2 AM; the first check of the morning catches up.
async function refreshWaitlisted() {
  const hour = Number(localParts().hour);
  if (hour >= 22 || hour < 5) return 0;
  const { data, error } = await db.from("requests").select("user_id,cls:classes!inner(starts_at,removed_at)")
    .eq("status", "waitlisted").gt("cls.starts_at", new Date().toISOString()).is("cls.removed_at", null);
  if (error) throw error;
  return data?.length ? await refreshMembers(data.map((r) => r.user_id), 60e3) : 0;
}

// "Remind me when it opens": a heads-up the moment booking opens, with a button to book.
// Goes to the member's phone; if no device takes it, it's emailed instead.
type DueReminder = { user_id: string; slot_id: number; name: string; starts_at: string; opens_at: string; instructor: string | null; room: string | null; email: string };
async function openReminder(r: DueReminder, test = false) {
  const book = `${APP_URL}#/email/${await makeToken(r.user_id, "book", r.slot_id, new Date(r.starts_at).getTime())}`;
  const where = [r.instructor, r.room].filter(Boolean).join(" · ");
  const title = `${test ? "Test: " : ""}Booking is open: ${r.name}`;
  const pushed = await pushTo(r.user_id, {
    title, body: `${fmtWhen(r.starts_at)}${where ? ` · ${where}` : ""}. Tap to book your spot.`,
    url: book, tag: `opens-${r.slot_id}`, actions: [{ action: "book", title: "Book now", url: book }, { action: "ok", title: "Not now" }],
  }).catch(() => 0);
  if (pushed || !RESEND_API_KEY || !EMAIL_FROM) return pushed ? "push" : "none";
  const p = { id: r.user_id, email: r.email, full_name: null, notify_email: true } as Profile;
  const inner = `<p style="font-size:15px">Booking just opened for a class you asked to be reminded about:</p>
    <p style="font-size:16px;margin:14px 0"><b>${esc(r.name)}</b><br><span style="color:#4a4f59;font-size:14px">${esc(fmtWhen(r.starts_at))}${where ? ` · ${esc(where)}` : ""}</span></p>
    <p style="margin:18px 0">${btn(book, "Book now", true)}</p>
    <p style="color:#4a4f59;font-size:13px">Popular classes fill fast, so it's best to book soon. If it's full, this puts you on the waitlist.</p>`;
  const footer = `You asked ClassClaim to remind you when booking opens. Manage reminders under <a href="${APP_URL}#/plan" style="color:#8b909b">My classes</a>. Turn on notifications in the app to get these on your phone instead.`;
  await sendEmail(r.email, title, emailShell(p, inner, footer),
    `Booking just opened for ${r.name}, ${fmtWhen(r.starts_at)}${where ? ` (${where})` : ""}.\n\nBook now: ${book}`).catch((e) => console.error("reminder email failed", e));
  return "email";
}

async function sendOpenReminders() {
  const { data, error } = await db.rpc("claim_due_reminders", { lookahead_seconds: LOOKAHEAD_SECONDS });
  if (error) throw error;
  const due = (data ?? []) as DueReminder[];
  if (!due.length) return 0;
  // Already booked or set to auto-book? Then there's nothing to remind about.
  const { data: reqs } = await db.from("requests").select("user_id,slot_id,status")
    .in("slot_id", [...new Set(due.map((r) => r.slot_id))]).in("status", ["scheduled", "in_progress", "booked", "waitlisted"]);
  const skip = new Set((reqs ?? []).map((q) => `${q.user_id}|${q.slot_id}`));
  const todo = due.filter((r) => !skip.has(`${r.user_id}|${r.slot_id}`)).sort((a, b) => a.opens_at.localeCompare(b.opens_at));
  let sent = 0;
  for (const r of todo) {
    // Land a few seconds before the window opens: tapping Book that early just books it at the open.
    await sleep(new Date(r.opens_at).getTime() - Date.now() - 5000);
    if ((await openReminder(r).catch((e) => { console.error("open reminder failed", e); return "none"; })) !== "none") sent++;
  }
  return sent;
}

// Admin: a sample reminder for your next class (or a plain test if you have none).
async function pushTest(me: Profile & { is_admin: boolean }) {
  if (!me.is_admin) throw new HttpError(403, "Only the admin can send a test notification.");
  const { count } = await db.from("push_subscriptions").select("endpoint", { count: "exact", head: true }).eq("user_id", me.id);
  if (!count) throw new HttpError(400, "Turn on notifications in the menu first (on the device you want to test).");
  const { data: mine } = await db.from("requests").select("slot_id,status").eq("user_id", me.id).in("status", ["booked", "waitlisted"]);
  const { data: next } = await db.from("classes").select("slot_id,name,starts_at,room,instructor")
    .in("slot_id", (mine ?? []).map((r) => r.slot_id).concat(-1)).gt("starts_at", new Date().toISOString()).is("removed_at", null)
    .order("starts_at").limit(1).maybeSingle();
  const msg = next ? await reminderMsg(me.id, next, mine!.find((r) => r.slot_id === next.slot_id)!.status, true)
    : { title: "Test notification", body: "Notifications from ClassClaim are working.", tag: "test" };
  const sent = await pushTo(me.id, msg);
  if (!sent) throw new HttpError(502, "No device accepted the notification. Try turning notifications off and on again.");
  return { sent, sample: next ? next.name : null };
}

// ---------------------------------------------------------------------------
// Monthly check-in: on the 1st, members confirm the weekly classes they still want.
// Reminders go out daily at 9 AM through the 5th; anything unconfirmed after that is paused.
// The rules themselves (who's due, who's exempt) live in the database (0007_monthly_checkin.sql).

const CHECKIN_LAST_DAY = 5;
const CHECKIN_HOUR = 9;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
type PendingRule = { user_id: string; rule_id: string; class_name: string; weekday: number; local_time: string };
const ruleWhen = (r: { weekday: number; local_time: string }) => {
  const [h, m] = r.local_time.split(":").map(Number);
  return `${DAY_NAMES[r.weekday]}s at ${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};
const cycleInfo = (nextIfPast = false) => {
  const lp = localParts();
  const cycle = `${lp.year}-${lp.month}-01`;
  const due = new Date(`${lp.year}-${lp.month}-${pad2(CHECKIN_LAST_DAY)}T12:00:00Z`);
  if (nextIfPast && Number(lp.day) > CHECKIN_LAST_DAY) due.setUTCMonth(due.getUTCMonth() + 1); // tests: show the next deadline
  const deadline = due.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
  return { day: Number(lp.day), hour: Number(lp.hour), today: `${lp.year}-${lp.month}-${lp.day}`, cycle, deadline };
};
const groupByUser = (rows: PendingRule[]) => {
  const m = new Map<string, PendingRule[]>();
  for (const r of rows) m.set(r.user_id, [...(m.get(r.user_id) ?? []), r]);
  return m;
};
const btn = (href: string, label: string, primary = false) => `<a href="${href}" style="display:inline-block;padding:${primary ? "11px 18px" : "7px 12px"};border-radius:8px;font-size:${primary ? 15 : 13}px;font-weight:700;text-decoration:none;white-space:nowrap;${primary ? "background:#3b5bdb;color:#fff" : "border:1px solid #d0d4dc;color:#3b5bdb"}">${label}</a>`;
const emailShell = (p: Profile, inner: string, footer: string) => `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:8px 4px;color:#16181d">
    <table role="presentation" style="border-collapse:collapse;margin:0 0 14px"><tr>
      <td style="padding:0 10px 0 0;vertical-align:middle"><a href="${APP_URL}"><img src="${APP_URL.replace(/\/?$/, "/")}icons/icon-192.png" width="36" height="36" alt="ClassClaim" style="display:block;border:0;border-radius:8px" /></a></td>
      <td style="vertical-align:middle;font-size:18px;font-weight:700;color:#16181d">ClassClaim</td></tr></table>
    <p style="font-size:15px">${p.full_name?.split(" ")[0] ? `Hi ${esc(p.full_name.split(" ")[0])},` : "Hi,"}</p>${inner}
    <p style="color:#8b909b;font-size:12px;margin-top:26px">${footer}</p></div>`;

// The reminder email (daily from the 1st through the 5th), plus a push.
async function checkinNotice(p: Profile & { confirm_email?: boolean }, rules: PendingRule[], info: ReturnType<typeof cycleInfo>, test = false) {
  const left = CHECKIN_LAST_DAY - info.day + 1;
  const lastDay = !test && left <= 1;
  const exp = Date.now() + 60 * 86400e3;
  const all = `${APP_URL}#/email/${await makeToken(p.id, "confirm", null, exp)}`;
  const stop = `${APP_URL}#/email/${await makeToken(p.id, "stop_confirm", null, Date.now() + 120 * 86400e3)}`;
  const rows: string[] = [], lines: string[] = [];
  for (const r of rules) {
    const one = `${APP_URL}#/email/${await makeToken(p.id, "confirm", r.rule_id as unknown as number, exp)}`;
    rows.push(`<tr><td style="padding:11px 0;border-top:1px solid #e3e5ea"><div style="font-weight:700;font-size:15px">${esc(r.class_name)}</div>
      <div style="color:#4a4f59;font-size:13px">${esc(ruleWhen(r))}</div></td>
      <td style="padding:11px 0;border-top:1px solid #e3e5ea;text-align:right">${btn(one, "Keep")}</td></tr>`);
    lines.push(`${r.class_name}, ${ruleWhen(r)}\n  Keep: ${one}`);
  }
  const n = rules.length, cls = `weekly class${n === 1 ? "" : "es"}`;
  const when = lastDay ? "<b>Today is the last day</b>" : `Please confirm by <b>${esc(info.deadline)}</b> (end of day)`;
  const inner = `<p style="font-size:15px">It's time for the monthly check-in. ClassClaim has ${n === 1 ? "this" : "these"} ${cls} on AutoBook for you.
      ${when} to keep ${n === 1 ? "it" : "them"} going. Anything not kept will be paused. Classes already scheduled still book, and you can turn paused ones back on any time.</p>
    <p style="margin:18px 0">${btn(all, n === 1 ? "Keep it" : `Keep all ${n}`, true)}</p>
    <table style="width:100%;border-collapse:collapse">${rows.join("")}</table>
    <p style="color:#4a4f59;font-size:13px;margin-top:16px">This keeps spots from being held for people who no longer come. You can also confirm in the app under <a href="${APP_URL}#/plan" style="color:#3b5bdb">My classes</a>.</p>`;
  const footer = `You get this on the 1st of each month, and daily until you confirm. <a href="${stop}" style="color:#8b909b">Stop these emails</a> (your weekly classes will then pause each month unless you confirm in the app).`;
  const subject = `${test ? "Test: " : ""}${lastDay ? "Last day to confirm" : `Confirm your ${cls} by ${info.deadline}`}`;
  const text = `It's time for the monthly check-in. Confirm by ${info.deadline} to keep your ${cls}:\n\n${lines.join("\n\n")}\n\nKeep all: ${all}\n\nStop these emails: ${stop}`;
  let emailed = false;
  if ((p.confirm_email !== false || test) && RESEND_API_KEY && EMAIL_FROM) { await sendEmail(p.email, subject, emailShell(p, inner, footer), text, stop); emailed = true; }
  await pushTo(p.id, { title: lastDay ? "Last day to confirm your weekly classes" : "Confirm your weekly classes",
    body: `Keep ${n} ${cls} on AutoBook: confirm by ${info.deadline}.`, url: `${APP_URL}#/plan`, tag: "checkin" }).catch(() => 0);
  return emailed;
}

async function pausedNotice(p: Profile & { confirm_email?: boolean }, rules: PendingRule[]) {
  const resume = `${APP_URL}#/email/${await makeToken(p.id, "confirm", null, Date.now() + 60 * 86400e3)}`;
  const n = rules.length, cls = `weekly class${n === 1 ? "" : "es"}`;
  const list = rules.map((r) => `<li><b>${esc(r.class_name)}</b>, ${esc(ruleWhen(r))}</li>`).join("");
  const inner = `<p style="font-size:15px">Your ${cls} ${n === 1 ? "wasn't" : "weren't"} confirmed this month, so ClassClaim paused AutoBook for:</p>
    <ul style="color:#4a4f59;padding-left:18px">${list}</ul>
    <p style="font-size:15px">Classes that were already scheduled will still book. Want ${n === 1 ? "it" : "them"} back?</p>
    <p style="margin:18px 0">${btn(resume, "Turn back on", true)}</p>`;
  if (p.confirm_email !== false && RESEND_API_KEY && EMAIL_FROM) {
    await sendEmail(p.email, `AutoBook paused`, emailShell(p, inner, "You can also turn them back on under My classes in the app."),
      `Not confirmed this month, so AutoBook is paused for:\n${rules.map((r) => `- ${r.class_name}, ${ruleWhen(r)}`).join("\n")}\n\nTurn back on: ${resume}`);
  }
  await pushTo(p.id, { title: "AutoBook paused", body: `${n} ${cls} weren't confirmed. Tap to turn them back on.`, url: `${APP_URL}#/plan`, tag: "checkin" }).catch(() => 0);
}

// Runs every hour (from the digest job).
async function checkins() {
  const info = cycleInfo();
  if (info.day > CHECKIN_LAST_DAY) {
    const { data, error } = await db.rpc("lapse_unconfirmed");
    if (error) throw error;
    const byUser = groupByUser((data ?? []) as PendingRule[]);
    if (byUser.size) {
      const { data: people } = await db.from("profiles").select("*").in("id", [...byUser.keys()]);
      for (const p of people ?? []) await pausedNotice(p, byUser.get(p.id)!).catch((e) => console.error("paused notice failed", p.id, e));
    }
    return { paused: data?.length ?? 0 };
  }
  if (info.hour < CHECKIN_HOUR) return { waiting: `reminders go out at ${CHECKIN_HOUR}:00` };
  const { data, error } = await db.rpc("rules_pending_confirm");
  if (error) throw error;
  const byUser = groupByUser((data ?? []) as PendingRule[]);
  if (!byUser.size) return { reminded: 0 };
  const { data: people } = await db.from("profiles").select("*").in("id", [...byUser.keys()])
    .or(`confirm_notice_on.is.null,confirm_notice_on.lt.${info.today}`);
  let reminded = 0;
  for (const p of people ?? []) {
    await db.from("profiles").update({ confirm_notice_on: info.today, confirm_notice_cycle: info.cycle }).eq("id", p.id); // once a day
    try { await checkinNotice(p, byUser.get(p.id)!, info); reminded++; } catch (e) { console.error("check-in notice failed", p.id, e); }
  }
  return { reminded };
}

// ---------------------------------------------------------------------------
// sync: refresh the class list, record changes, create requests from weekly rules

async function sync() {
  if (await bookingPaused()) return { skipped: "ClassClaim is paused" };
  const ss = new SuperSaaS("");
  let page;
  try {
    page = await ss.loadSchedule();
    if (!page.classes.length) throw new Error("No classes found on the schedule page");
  } catch (e) {
    await db.from("site_status").upsert({ id: 1, last_sync_at: new Date().toISOString(), last_sync_ok: false, last_sync_error: String(e) });
    throw e;
  }
  const fresh = page.classes;
  const minStart = fresh.reduce((m, c) => (c.starts_at < m ? c.starts_at : m), fresh[0].starts_at);
  const maxStart = fresh.reduce((m, c) => (c.starts_at > m ? c.starts_at : m), fresh[0].starts_at);

  const { data: existing, error } = await db.from("classes")
    .select("slot_id,name,instructor,room,starts_at,removed_at")
    .gte("starts_at", minStart).lte("starts_at", maxStart);
  if (error) throw error;
  const known = new Map((existing ?? []).map((c) => [c.slot_id, c]));
  const seenIds = new Set(fresh.map((c) => c.slot_id));
  const now = new Date().toISOString();
  const changes: Record<string, unknown>[] = [];

  for (const c of fresh) {
    const old = known.get(c.slot_id);
    if (!old) continue;
    const base = { slot_id: c.slot_id, class_name: c.name, starts_at: c.starts_at };
    if (old.removed_at) changes.push({ ...base, kind: "restored" });
    if (new Date(old.starts_at).getTime() !== new Date(c.starts_at).getTime()) {
      changes.push({ ...base, kind: "time", old_value: fmtWhen(old.starts_at), new_value: fmtWhen(c.starts_at) });
    }
    if ((old.instructor ?? "") !== (c.instructor ?? "")) changes.push({ ...base, kind: "instructor", old_value: old.instructor, new_value: c.instructor });
    if (old.name !== c.name) changes.push({ ...base, kind: "name", old_value: old.name, new_value: c.name });
    if ((old.room ?? "") !== (c.room ?? "")) changes.push({ ...base, kind: "room", old_value: old.room, new_value: c.room });
  }

  const removed = (existing ?? []).filter((c) => !seenIds.has(c.slot_id) && !c.removed_at && c.starts_at > now);
  for (const c of removed) {
    changes.push({ slot_id: c.slot_id, class_name: c.name, starts_at: c.starts_at, kind: "removed", old_value: fmtWhen(c.starts_at) });
  }

  // Upsert in chunks.
  const rows = fresh.map((c) => ({ ...c, removed_at: null, last_seen_at: now }));
  for (let i = 0; i < rows.length; i += 500) {
    const { error: e } = await db.from("classes").upsert(rows.slice(i, i + 500), { onConflict: "slot_id" });
    if (e) throw e;
  }
  if (removed.length) {
    const ids = removed.map((c) => c.slot_id);
    await db.from("classes").update({ removed_at: now }).in("slot_id", ids);
    const { data: hit } = await db.from("requests")
      .update({ status: "class_removed", message: "This class was removed from the schedule.", completed_at: now })
      .in("slot_id", ids).in("status", ["scheduled"]).select("user_id, slot_id, status");
    // Members already booked or waitlisted keep that status (if the class comes back, so do they), but they're told too.
    const { data: held } = await db.from("requests").select("user_id, slot_id, status")
      .in("slot_id", ids).in("status", ["booked", "waitlisted"]);
    await notifyRemoved([...(hit ?? []), ...(held ?? [])], removed).catch((e) => console.error("removed notices failed", e));
  }
  const restoredIds = changes.filter((c) => c.kind === "restored").map((c) => c.slot_id as number);
  if (restoredIds.length) {
    await db.from("requests").update({ status: "scheduled", message: null, completed_at: null })
      .in("slot_id", restoredIds).eq("status", "class_removed");
  }
  if (changes.length) await db.from("class_changes").insert(changes);

  const { data: created } = await db.rpc("materialize_rules");
  await db.rpc("materialize_reminders");
  await notifyStandIns().catch((e) => console.error("stand-in notices failed", e));
  await db.from("site_status").upsert({
    id: 1, last_sync_at: now, last_sync_ok: true, last_sync_error: null,
    lead_hours: page.leadHours, open_minutes: page.openTimes.slice(0, 7), class_count: fresh.length,
  });
  return { classes: fresh.length, changes: changes.length, removed: removed.length, newRequests: created ?? 0 };
}

// Extra readings in the first minutes after booking opens (cron at :01, :02, :03, :05, :10,
// :15, :30, :45), so the admin's class insights can tell how fast classes fill. It only
// contacts the class site when a class opened in the last 50 minutes: once a day, around 5 AM.
async function peek() {
  if (await bookingPaused()) return { skipped: "ClassClaim is paused" };
  const nowIso = new Date().toISOString();
  const { data: opened } = await db.from("classes").select("slot_id").is("removed_at", null)
    .gte("opens_at", new Date(Date.now() - 50 * 60e3).toISOString()).lte("opens_at", nowIso).limit(1);
  if (!opened?.length) return { skipped: "nothing opened recently" };
  const page = await new SuperSaaS("").loadSchedule();
  const rows = page.classes.map((c) => ({ slot_id: c.slot_id, capacity: c.capacity, booked: c.booked, waitlist: c.waitlist }));
  const { data: changed, error } = await db.rpc("apply_class_counts", { rows });
  if (error) throw error;
  return { checked: rows.length, changed };
}

async function notifyRemoved(hits: { user_id: string; slot_id: number; status: string }[], removed: { slot_id: number; name: string; starts_at: string }[]) {
  if (!hits.length) return;
  const { data: people } = await db.from("profiles").select("id,email,notify_email").in("id", [...new Set(hits.map((h) => h.user_id))]);
  for (const h of hits) {
    const p = people?.find((x) => x.id === h.user_id);
    const c = removed.find((x) => x.slot_id === h.slot_id);
    const mine = h.status === "booked" ? ". You were booked in this class." : h.status === "waitlisted" ? ". You were on its waitlist." : ", so it won't be booked.";
    if (p?.notify_email && c) {
      await notify(p.email, `Class removed: ${c.name}`, `${c.name} on ${fmtWhen(c.starts_at)} was removed from the schedule${mine}`);
    }
    if (c) await pushTo(h.user_id, { title: `Class removed: ${c.name}`, body: `${fmtWhen(c.starts_at)} was taken off the schedule${mine}`, tag: `removed-${c.slot_id}`, url: `${APP_URL}#/changes` }).catch(() => 0);
  }
}

// ---------------------------------------------------------------------------
// run: book every scheduled request whose window opens within the next minute

type Req = { id: string; user_id: string; slot_id: number; join_waitlist: boolean };
type Klass = { slot_id: number; name: string; starts_at: string; opens_at: string };
type Profile = { id: string; email: string; full_name: string | null; notify_email: boolean; supersaas_login?: string | null };

// What this member types to sign in to the Monon schedule: a username if they gave one, else their email.
const mononLogin = (p: { email: string; supersaas_login?: string | null }) => p.supersaas_login || p.email;

async function finish(r: Req, patch: Record<string, unknown>) {
  await db.from("requests").update({ ...patch, completed_at: new Date().toISOString() }).eq("id", r.id);
}

async function bookOne(ss: SuperSaaS, person: Profile, r: Req, k: Klass, opts: { waitForOpen: boolean }) {
  const opensAt = new Date(k.opens_at).getTime();
  if (opts.waitForOpen) await sleep(opensAt - Date.now() + 250);
  const deadline = Math.max(Date.now(), opensAt) + RETRY_WINDOW_SECONDS * 1000;
  let last = { ok: false, waitlisted: false, message: "" };
  for (let attempt = 1; ; attempt++) {
    const live = ss.page?.classes.find((c) => c.slot_id === r.slot_id);
    if (!live) {
      await finish(r, { status: "class_removed", message: "This class is no longer on the schedule." });
      return { status: "class_removed" };
    }
    if (live.booked >= live.capacity && !r.join_waitlist) {
      await finish(r, { status: "failed", message: "The class was full and joining the waitlist is turned off." });
      return { status: "failed" };
    }
    if (ss.page?.mine.includes(r.slot_id)) {
      last = { ok: true, waitlisted: false, message: "Already registered on SuperSaaS." };
      break;
    }
    last = await ss.book(r.slot_id, person.full_name!);
    if (last.ok || Date.now() > deadline) break;
    await sleep(attempt < 5 ? 1000 : 3000);
  }

  // The booking itself says whether it's on the waitlist; the reply to "Book" is only the fallback.
  const look = () => ss.findBooking(r.slot_id).catch(() => null);
  const booking = last.ok ? await look() ?? await look() : null;
  const status = last.ok ? ((booking?.waitlisted ?? last.waitlisted) ? "waitlisted" : "booked") : "failed";
  const booking_id = booking?.id ?? null;
  await finish(r, { status, booking_id, message: last.message || null });
  if (person.notify_email) {
    const what = status === "booked" ? "You're booked" : status === "waitlisted" ? "You're on the waitlist" : "Booking failed";
    await notify(person.email, `${what}: ${k.name}`,
      `${what} for ${k.name} on ${fmtWhen(k.starts_at)}.${last.message ? `\n\nSuperSaaS said: ${last.message}` : ""}`);
  }
  if (opts.waitForOpen) { // automatic bookings only; when you book in the app you already see the result
    const what = status === "booked" ? "You're booked" : status === "waitlisted" ? "You're on the waitlist" : "Couldn't book";
    await pushTo(person.id, { title: `${what}: ${k.name}`, tag: `booking-${k.slot_id}`, url: `${APP_URL}#/plan`,
      body: `${fmtWhen(k.starts_at)}${status === "failed" && last.message ? `. ${last.message}` : ""}` }).catch(() => 0);
  }
  return { status, message: last.message };
}

async function run() {
  // Class reminders go out alongside booking, never ahead of it.
  const reminding = remind().catch((e) => { console.error("reminders failed", e); return 0; });
  const opening = sendOpenReminders().catch((e) => { console.error("open reminders failed", e); return 0; });
  await db.rpc("tidy_requests");
  if (await bookingPaused()) return { paused: true, reminded: await reminding, opening: await opening }; // scheduled classes wait
  const { data: claimed, error } = await db.rpc("claim_due_requests", { lookahead_seconds: LOOKAHEAD_SECONDS });
  if (error) throw error;
  const due = (claimed ?? []) as Req[];
  if (!due.length) return { processed: 0, reminded: await reminding, opening: await opening };

  const [{ data: people }, { data: klasses }] = await Promise.all([
    db.from("profiles").select("id,email,full_name,notify_email,supersaas_login").in("id", [...new Set(due.map((r) => r.user_id))]),
    db.from("classes").select("slot_id,name,starts_at,opens_at").in("slot_id", [...new Set(due.map((r) => r.slot_id))]),
  ]);

  const byUser = new Map<string, Req[]>();
  for (const r of due) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r]);

  const results = await Promise.all([...byUser].map(async ([userId, reqs]) => {
    const person = people?.find((p) => p.id === userId) as Profile | undefined;
    if (!person?.full_name) {
      await Promise.all(reqs.map((r) => finish(r, { status: "failed", message: "Account isn't linked to SuperSaaS yet." })));
      return reqs.length;
    }
    const ss = new SuperSaaS(mononLogin(person));
    try {
      await ss.signIn(); // log in before the window opens so the booking itself is instant
    } catch (e) {
      await Promise.all(reqs.map((r) => finish(r, { status: "failed", message: String((e as Error).message) })));
      return reqs.length;
    }
    const ordered = reqs
      .map((r) => ({ r, k: klasses!.find((k) => k.slot_id === r.slot_id)! }))
      .sort((a, b) => a.k.opens_at.localeCompare(b.k.opens_at));
    for (const { r, k } of ordered) {
      try {
        await bookOne(ss, person, r, k, { waitForOpen: true });
      } catch (e) {
        await finish(r, { status: "failed", message: String((e as Error).message) });
      }
    }
    return reqs.length;
  }));
  return { processed: results.reduce((a, b) => a + b, 0), reminded: await reminding, opening: await opening };
}

// ---------------------------------------------------------------------------
// Signed-in actions

async function linkAccount(me: Profile, quiet?: Set<number>) {
  const ss = new SuperSaaS(mononLogin(me));
  const page = await ss.signIn();
  await db.from("profiles").update({ full_name: page.fullName, linked_at: new Date().toISOString() }).eq("id", me.id);
  await reconcile(me.id, ss, quiet);
  return { full_name: page.fullName, mine: page.mine };
}

const sha256Hex = async (s: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))), (b) => b.toString(16).padStart(2, "0")).join("");

// Private class list for a member's own devices, opened with a key from feed_keys. Read-only: it can't book
// or cancel. "fresh" first checks the class site, at most every 5 minutes, so changes made there are caught.
async function classFeed(key: unknown, fresh: boolean) {
  if (typeof key !== "string" || key.length < 32 || key.length > 200) throw new HttpError(401, "That key isn't valid.");
  const { data: row, error } = await db.from("feed_keys").select("key_hash,user_id,checked_at").eq("key_hash", await sha256Hex(key)).maybeSingle();
  if (error) throw error;
  if (!row) throw new HttpError(401, "That key isn't valid.");
  let checkedAt = row.checked_at as string | null, problem: string | null = null;
  if (fresh && (!checkedAt || Date.now() - new Date(checkedAt).getTime() > 5 * 60e3)) {
    try {
      const { data: who } = await db.from("profiles").select("*").eq("id", row.user_id).single();
      await linkAccount(who as Profile);
      checkedAt = new Date().toISOString();
      await db.from("feed_keys").update({ checked_at: checkedAt }).eq("key_hash", row.key_hash);
    } catch (e) {
      console.error("class feed check failed", e);
      problem = "Couldn't check the class site just now.";
    }
  }
  const { data, error: e2 } = await db.from("requests").select("slot_id,status,cls:classes!inner(name,starts_at,ends_at,removed_at)")
    .eq("user_id", row.user_id).in("status", ["booked", "waitlisted"])
    .gt("cls.ends_at", new Date().toISOString()).is("cls.removed_at", null);
  if (e2) throw e2;
  const classes = (data ?? []).map((r) => {
    const c = r.cls as unknown as { name: string; starts_at: string; ends_at: string };
    return { slot_id: r.slot_id, status: r.status, name: c.name, starts_at: c.starts_at, ends_at: c.ends_at };
  }).sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  return { classes, checked_at: checkedAt, problem };
}

const DIRECT = ["Booked directly on SuperSaaS.", "Registered on SuperSaaS."]; // admin_stats() leaves these out

// Bring our records in line with what SuperSaaS says this person is registered for.
// "mine" on the schedule page covers booked and waitlisted alike, so classes with a waitlist are looked up one by one.
async function reconcile(userId: string, ss: SuperSaaS, quiet?: Set<number>) {
  if (!ss.page!.mineShown) throw new Error("SuperSaaS didn't show this member's bookings"); // don't mistake that for having none
  const mine = ss.page!.mine as number[];
  const now = new Date().toISOString();
  const { data: reqs } = await db.from("requests").select("id,slot_id,status,message,completed_at").eq("user_id", userId);
  // Only change a record if nothing else (a booking, an unbooking) has changed it since we read it.
  const change = (r: { id: string; status: string }, patch: Record<string, unknown>) =>
    db.from("requests").update(patch).eq("id", r.id).eq("status", r.status).select("id");
  // Two days back, so a spot that opened up shortly before class still counts as booked.
  const { data: recent } = await db.from("classes").select("slot_id,starts_at").in("slot_id", mine.length ? mine : [-1])
    .gt("starts_at", new Date(Date.now() - 48 * 3600e3).toISOString());
  const upcomingIds = new Set((recent ?? []).filter((c) => new Date(c.starts_at) > new Date()).map((c) => c.slot_id as number));
  const ours = new Map((reqs ?? []).map((r) => [r.slot_id as number, r]));

  const hasWaitlist = new Set(ss.page!.classes.filter((c) => c.waitlist > 0).map((c) => c.slot_id as number));
  const check = (recent ?? []).map((c) => c.slot_id as number)
    .filter((id) => ours.get(id)?.status === "waitlisted" || (upcomingIds.has(id) && hasWaitlist.has(id)));
  const found = new Map(await Promise.all(check.map(async (id) =>
    [id, await ss.findBooking(id).catch(() => null) ?? await ss.findBooking(id).catch(() => null)] as const)));
  // "waitlisted", "booked", or null if the site didn't say (then we leave things as they are until the next check).
  const statusOf = (id: number) => {
    if (!found.has(id)) return "booked";
    const w = found.get(id)?.waitlisted;
    return w == null ? null : w ? "waitlisted" : "booked";
  };

  for (const r of reqs ?? []) {
    // Booked or unbooked through ClassClaim after we loaded the page: the page is the older of the two.
    if (r.completed_at && new Date(r.completed_at).getTime() >= ss.loadedAt) continue;
    const has = mine.includes(r.slot_id);
    if (has && ["scheduled", "failed", "cancelled", "skipped"].includes(r.status)) {
      const status = statusOf(r.slot_id);
      if (status) await change(r, { status, message: "Registered on SuperSaaS.", completed_at: (status === "waitlisted" && found.get(r.slot_id)?.madeAt) || now });
    } else if (has && ["booked", "waitlisted"].includes(r.status) && found.has(r.slot_id)) {
      const status = statusOf(r.slot_id);
      if (!status || status === r.status) continue;
      const message = DIRECT.includes(r.message ?? "") ? "Registered on SuperSaaS."
        : status === "booked" ? "A spot opened up, so you're off the waitlist." : "You joined the waitlist.";
      const madeAt = status === "waitlisted" ? found.get(r.slot_id)?.madeAt : null; // keeps the waitlist order right
      const { data: changed } = await change(r, { status, message, ...(madeAt ? { completed_at: madeAt } : {}) });
      if (status === "booked" && changed?.length && upcomingIds.has(r.slot_id) && !quiet?.has(r.slot_id)) {
        await offWaitlist(userId, r.slot_id).catch((e) => console.error("off-waitlist notice failed", e));
      }
    } else if (!has && ["booked", "waitlisted"].includes(r.status)) {
      const { data: k } = await db.from("classes").select("starts_at").eq("slot_id", r.slot_id).single();
      if (k && k.starts_at > now) {
        await change(r, { status: "cancelled", message: "No longer registered on SuperSaaS.", completed_at: now });
      }
    }
  }
  const extra = [...upcomingIds].filter((id) => !ours.has(id) && statusOf(id));
  if (extra.length) {
    await db.from("requests").upsert(extra.map((slot_id) => {
      const status = statusOf(slot_id);
      return { user_id: userId, slot_id, status, message: status === "booked" ? "Booked directly on SuperSaaS." : "Registered on SuperSaaS.",
        completed_at: (status === "waitlisted" && found.get(slot_id)?.madeAt) || now };
    }), { onConflict: "user_id,slot_id", ignoreDuplicates: true });
  }
}

async function requestClass(me: Profile, slotId: number, joinWaitlist: boolean) {
  const { data: k } = await db.from("classes").select("slot_id,name,weekday,local_time,starts_at,opens_at,removed_at").eq("slot_id", slotId).single();
  if (!k || k.removed_at) throw new HttpError(404, "That class isn't on the schedule anymore.");
  if (new Date(k.starts_at) <= new Date()) throw new HttpError(400, "That class has already started.");

  const { data: existing } = await db.from("requests").select("*").eq("user_id", me.id).eq("slot_id", slotId).maybeSingle();
  if (existing && ["booked", "waitlisted", "in_progress"].includes(existing.status)) return { status: existing.status };

  // Popular classes: auto-booking ahead of opening is limited to a share of the spots.
  // (Weekly auto-books were checked when they were set up; booking once it's open isn't limited.)
  if (new Date(k.opens_at) > new Date() && !existing?.rule_id && existing?.status !== "scheduled") {
    const { data: room, error: re } = await db.rpc("limit_room",
      { p_name: k.name, p_weekday: k.weekday, p_time: k.local_time, p_slot: slotId, p_uid: me.id });
    if (re) throw re;
    if (room && room.free <= 0) {
      throw new HttpError(409, `This is a popular class, and its AutoBook spots for this date are all taken (${room.cap} of ${room.cap}). You can still get a reminder when booking opens and book it yourself.`);
    }
  }
  const { data: r, error } = await db.from("requests").upsert({
    ...(existing ? { id: existing.id } : {}), user_id: me.id, slot_id: slotId, join_waitlist: joinWaitlist,
    status: "scheduled", message: null, completed_at: null, booking_id: null,
  }, { onConflict: "user_id,slot_id" }).select().single();
  if (error) throw error;

  if (new Date(k.opens_at) > new Date()) return { status: "scheduled", opens_at: k.opens_at };

  // Window is already open: book right now.
  if (await bookingPaused()) throw new HttpError(503, PAUSED_MSG);
  const { data: claimed } = await db.from("requests").update({ status: "in_progress", claimed_at: new Date().toISOString() })
    .eq("id", r.id).eq("status", "scheduled").select().single();
  if (!claimed) return { status: "in_progress" };
  if (!me.full_name) await linkAccount(me).then((x) => (me.full_name = x.full_name));
  const ss = new SuperSaaS(mononLogin(me));
  await ss.signIn();
  return await bookOne(ss, me, claimed as Req, k as Klass, { waitForOpen: false });
}

async function cancelClass(me: Profile, slotId: number, via: "app" | "link" = "app") {
  const { data: r } = await db.from("requests").select("*").eq("user_id", me.id).eq("slot_id", slotId).maybeSingle();
  const now = new Date().toISOString();
  if (r && r.status === "scheduled") {
    await db.from("requests").update({ status: "skipped", completed_at: now, message: "You turned off AutoBook for this class." }).eq("id", r.id);
    return { status: "skipped" };
  }
  const ss = new SuperSaaS(mononLogin(me));
  await ss.signIn();
  if (!ss.page!.mine.includes(slotId)) {
    if (r) await db.from("requests").update({ status: "cancelled", completed_at: now, message: "Not registered on SuperSaaS." }).eq("id", r.id);
    return { status: "cancelled" };
  }
  const result = await ss.cancel(slotId);
  if (!result.ok) throw new HttpError(502, result.message);
  // The app shows this as "Unbooked" or "Left waitlist". Keep the message as is: admin_stats() counts by it.
  const patch = { status: "cancelled", completed_at: now, message: "Cancelled from ClassClaim.",
    cancelled_via: r?.status === "waitlisted" ? `${via}_waitlist` : via };
  if (r) await db.from("requests").update(patch).eq("id", r.id);
  else await db.from("requests").insert({ user_id: me.id, slot_id: slotId, ...patch });
  return { status: "cancelled" };
}

// ---------------------------------------------------------------------------
// Joining: anyone registered on the class site can ask for access; the admin approves.

const redirectFor = (r: unknown) => (typeof r === "string" && /^https?:\/\//.test(r) ? r : APP_URL || undefined);

// Emails a one-time sign-in link (through the project's own email settings).
async function sendLink(addr: string, redirectTo?: string) {
  const temp = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await temp.auth.signInWithOtp({ email: addr, options: { shouldCreateUser: false, emailRedirectTo: redirectTo } });
  if (error) {
    throw new HttpError(/rate limit/i.test(error.message) ? 429 : 500,
      /rate limit/i.test(error.message) ? "Too many sign-in emails just now. Please try again in a few minutes." : error.message);
  }
}

async function createAccount(addr: string, fullName: string | null, login: string | null = null) {
  const { error } = await db.auth.admin.createUser({ email: addr, email_confirm: true });
  if (error && !/already/i.test(error.message)) throw new HttpError(500, error.message);
  if (fullName) await db.from("profiles").update({ full_name: fullName }).eq("email", addr).is("full_name", null);
  if (login) await db.from("profiles").update({ supersaas_login: login }).eq("email", addr).is("supersaas_login", null);
}

// A Monon schedule username, cleaned up; null when it's blank or just the member's email.
function cleanLogin(raw: unknown, email: string): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!v || v.toLowerCase() === email) return null;
  if (v.length > 100) throw new HttpError(400, "That username is too long.");
  return v;
}

// A member adds, changes or clears their Monon username. Checked against the schedule before saving.
async function setMononLogin(me: Profile, raw: unknown) {
  const login = cleanLogin(raw, me.email.toLowerCase());
  try {
    await new SuperSaaS(login ?? me.email).signIn();
  } catch {
    throw new HttpError(404, login
      ? "The Monon schedule didn't accept that username. Check it matches the one you sign in with there."
      : "The Monon schedule didn't accept your email. If you sign in there with a username, enter it here.");
  }
  await db.from("profiles").update({ supersaas_login: login }).eq("id", me.id);
  return await linkAccount({ ...me, supersaas_login: login });
}

// The welcome screen: what should happen for this email?
async function start(email: unknown, redirectTo: unknown, username?: unknown, invite?: unknown) {
  if (!isEmail(email)) throw new HttpError(400, "Please enter a valid email address.");
  const addr = email.trim().toLowerCase();

  const { data: profile } = await db.from("profiles").select("id").eq("email", addr).maybeSingle();
  if (profile) {
    await sendLink(addr, redirectFor(redirectTo));
    return { status: "link_sent" };
  }

  const { data: request } = await db.from("access_requests").select("*").eq("email", addr).maybeSingle();
  const open = !(await approvalRequired());
  if (request?.status === "pending" && open) {
    // Waiting from before approval was switched off: let them in now.
    await createAccount(addr, request.full_name, request.supersaas_login);
    await db.from("access_requests").update({ status: "approved", decided_at: new Date().toISOString() }).eq("id", request.id);
    await sendLink(addr, redirectFor(redirectTo));
    await notifyAdminsOfJoin(request.full_name, addr).catch((e) => console.error("admin notice failed", e));
    return { status: "link_sent", joined: true };
  }
  if (request?.status === "pending") return { status: "pending", name: request.full_name };
  if (request?.status === "rejected") return { status: "rejected" };
  if (request?.status === "approved") {
    await createAccount(addr, request.full_name, request.supersaas_login);
    await sendLink(addr, redirectFor(redirectTo));
    return { status: "link_sent" };
  }

  // New here: the email must belong to an account on the class site.
  if (await bookingPaused()) throw new HttpError(503, "New sign-ups are paused right now. Please try again later.");
  const login = cleanLogin(username, addr);
  let fullName: string | null = null;
  try {
    fullName = (await new SuperSaaS(login ?? addr).signIn()).fullName ?? null;
  } catch {
    throw new HttpError(404, login
      ? "We couldn't find a Monon class account with that username. Use the exact username you sign in with on the Monon schedule."
      : "We couldn't find a Monon class account for that email. If you sign in to the Monon schedule with a username, tap \"I use a username\" and enter it.");
  }
  // Came from a member's invite link? Remember who, so they can see their friend joined.
  let invitedBy: string | null = null;
  if (typeof invite === "string" && /^[0-9a-f]{8}$/i.test(invite)) {
    const { data: inviter } = await db.from("profiles").select("id").eq("invite_code", invite.toLowerCase()).maybeSingle();
    invitedBy = inviter?.id ?? null;
  }
  if (open) {
    // Approval is switched off: their account is ready right away.
    const { error } = await db.from("access_requests").insert({ email: addr, full_name: fullName, supersaas_login: login, invited_by: invitedBy,
      status: "approved", decided_at: new Date().toISOString() });
    if (error && !/duplicate/i.test(error.message)) throw new HttpError(500, error.message);
    await createAccount(addr, fullName, login);
    await sendLink(addr, redirectFor(redirectTo));
    if (!error) await notifyAdminsOfJoin(fullName, addr).catch((e) => console.error("admin notice failed", e));
    return { status: "link_sent", joined: true, name: fullName };
  }
  const { error } = await db.from("access_requests").insert({ email: addr, full_name: fullName, supersaas_login: login, invited_by: invitedBy });
  if (error && !/duplicate/i.test(error.message)) throw new HttpError(500, error.message);
  if (!error) await notifyAdminsOfRequest(fullName, addr, login).catch((e) => console.error("admin notice failed", e));
  return { status: "requested", name: fullName };
}

async function approvalRequired() {
  const { data } = await db.from("app_settings").select("require_approval").eq("id", 1).maybeSingle();
  return data?.require_approval !== false;
}

// Approval is off and someone joined: one quiet notification per admin (each new one replaces the last).
async function notifyAdminsOfJoin(fullName: string | null, email: string) {
  const { data: admins } = await db.from("profiles").select("id").eq("is_admin", true);
  const url = `${APP_URL}#/requests`;
  await Promise.all(((admins ?? []) as { id: string }[]).map((a) =>
    pushTo(a.id, { title: "New member", body: `${fullName || email} joined ClassClaim.`, url, tag: "new-member" })
      .catch((e) => console.error("admin push failed", e))));
}

// An admin removes a member: their account and everything in it is deleted, and they can't rejoin
// (their access request is marked rejected; "Approve anyway" lets them back in). Bookings already made
// on the Monon schedule stay there.
async function removeMember(me: Profile & { is_admin: boolean }, id: unknown) {
  if (!me.is_admin) throw new HttpError(403, "Only the admin can remove members.");
  const uid = String(id ?? "");
  if (!uid || uid === me.id) throw new HttpError(400, "You can't remove yourself.");
  const { data: p } = await db.from("profiles").select("id,email,is_admin").eq("id", uid).maybeSingle();
  if (!p) throw new HttpError(404, "That member no longer exists.");
  if (p.is_admin) throw new HttpError(400, "Admins can't be removed here.");
  const now = new Date().toISOString();
  const { data: req } = await db.from("access_requests").select("id").eq("email", p.email).maybeSingle();
  if (req) await db.from("access_requests").update({ status: "rejected", decided_at: now, decided_by: me.id }).eq("id", req.id);
  else await db.from("access_requests").insert({ email: p.email, status: "rejected", decided_at: now, decided_by: me.id });
  const { error } = await db.auth.admin.deleteUser(uid);
  if (error) throw new HttpError(500, error.message);
  return { removed: true };
}

// Someone new is waiting: tell each admin with a notification and an email.
async function notifyAdminsOfRequest(fullName: string | null, email: string, login: string | null = null) {
  const { data: admins } = await db.from("profiles").select("id,email,full_name,notify_email").eq("is_admin", true);
  const url = `${APP_URL}#/requests`;
  const who = fullName || email;
  await Promise.all(((admins ?? []) as Profile[]).map(async (a) => {
    await pushTo(a.id, { title: "Waiting for your approval", body: `${who}${fullName ? ` (${email})` : ""} asked to join ClassClaim. Tap to review.`,
      url, tag: `access-${email}`, actions: [{ action: "review", title: "Review", url }] }).catch((e) => console.error("admin push failed", e));
    if (!RESEND_API_KEY || !EMAIL_FROM) return;
    const inner = `<p style="font-size:15px">Someone asked to join ClassClaim and is waiting for you:</p>
      <p style="font-size:16px;margin:14px 0"><b>${esc(fullName || "Name not found")}</b><br><span style="color:#4a4f59;font-size:14px">${esc(email)}</span>${login ? `<br><span style="color:#4a4f59;font-size:14px">Monon username: ${esc(login)}</span>` : ""}</p>
      <p style="margin:18px 0">${btn(url, "Review the request", true)}</p>
      <p style="color:#4a4f59;font-size:13px">They were found on the Monon class site. Approving emails them a sign-in link.</p>`;
    await sendEmail(a.email, `${who} is waiting for approval`, emailShell(a, inner, "You get this because you're a ClassClaim admin."),
      `${who} (${email}) asked to join ClassClaim and is waiting for your approval.\n\nReview: ${url}`)
      .catch((e) => console.error("admin email failed", e));
  }));
}

// ---------------------------------------------------------------------------
// Feedback and questions: from the account menu (signed in) or the welcome screen (anyone).
// Saved, then emailed to FEEDBACK_TO (comma-separated) or every admin, with Reply-To set to the sender.

const FEEDBACK_TO = (Deno.env.get("FEEDBACK_TO") ?? "").split(",").map((s) => s.trim()).filter(isEmail);

async function optionalUser(req: Request) {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  try {
    const { data } = await db.auth.getUser(jwt);
    if (!data.user) return null;
    const { data: profile } = await db.from("profiles").select("id,email,full_name").eq("id", data.user.id).maybeSingle();
    return profile as { id: string; email: string; full_name: string | null } | null;
  } catch { return null; }
}

async function feedback(req: Request, body: Record<string, unknown>) {
  if (typeof body.website === "string" && body.website) return { sent: true }; // a form-filling bot
  const kind = body.kind === "question" ? "question" : "feedback";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (message.length < 2) throw new HttpError(400, "Please write a message first.");
  if (message.length > 4000) throw new HttpError(400, "That message is too long. Please keep it under 4,000 characters.");
  const me = await optionalUser(req);
  const email = me?.email ?? (isEmail(body.email) ? body.email.trim().toLowerCase() : null);
  if (!email) throw new HttpError(400, "Please enter your email so we can reply.");
  const name = me?.full_name ?? (typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 100) : null);
  const page = typeof body.page === "string" ? body.page.slice(0, 200) : null;

  const hourAgo = new Date(Date.now() - 3600e3).toISOString();
  const [{ count: mine }, { count: all }] = await Promise.all([
    db.from("feedback").select("id", { count: "exact", head: true }).eq("email", email).gte("created_at", hourAgo),
    db.from("feedback").select("id", { count: "exact", head: true }).gte("created_at", hourAgo),
  ]);
  if ((mine ?? 0) >= 5 || (all ?? 0) >= 40) throw new HttpError(429, "Lots of messages just now. Please try again in a little while.");

  const { error } = await db.from("feedback").insert({ kind, user_id: me?.id ?? null, email, name, message, page });
  if (error) throw new HttpError(500, error.message);

  let to = FEEDBACK_TO;
  if (!to.length) {
    const { data: admins } = await db.from("profiles").select("email").eq("is_admin", true);
    to = (admins ?? []).map((a: { email: string }) => a.email);
  }
  if (!to.length || !RESEND_API_KEY || !EMAIL_FROM) return { sent: true };
  const who = name ? `${name} (${email})` : email;
  const label = kind === "question" ? "Question" : "Feedback";
  const subject = `ClassClaim ${label.toLowerCase()} from ${name || email}`;
  const html = `<div style="font-family:system-ui,sans-serif;font-size:15px;color:#1c1f24;max-width:560px">
    <p style="color:#4a4f59;font-size:13px;margin:0 0 10px">${label} from <b>${esc(who)}</b>${me ? " · member" : " · not signed in"}${page ? ` · ${esc(page)}` : ""}</p>
    <div style="white-space:pre-wrap;border-left:3px solid #6b7cff;padding:4px 0 4px 12px">${esc(message)}</div>
    <p style="color:#4a4f59;font-size:13px;margin-top:16px">Reply to this email to answer them directly.</p></div>`;
  const text = `${label} from ${who}${me ? " (member)" : " (not signed in)"}${page ? `, ${page}` : ""}:\n\n${message}\n\nReply to this email to answer them directly.`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: EMAIL_FROM, to, reply_to: email, subject, html, text }),
  });
  if (!res.ok) console.error("feedback email failed", await res.text());
  return { sent: true };
}

async function decide(me: Profile & { is_admin: boolean }, id: unknown, approve: boolean, redirectTo: unknown) {
  if (!me.is_admin) throw new HttpError(403, "Only the admin can approve requests.");
  const { data: request } = await db.from("access_requests").select("*").eq("id", String(id)).maybeSingle();
  if (!request) throw new HttpError(404, "That request no longer exists.");
  if (approve) {
    await createAccount(request.email, request.full_name, request.supersaas_login);
    await sendLink(request.email, redirectFor(redirectTo));
  }
  const { error } = await db.from("access_requests")
    .update({ status: approve ? "approved" : "rejected", decided_at: new Date().toISOString(), decided_by: me.id })
    .eq("id", request.id);
  if (error) throw new HttpError(500, error.message);
  return { status: approve ? "approved" : "rejected" };
}

// ---------------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  try {
    const body = await req.json().catch(() => ({}));
    const action = body.action as string;

    if (action === "sync" || action === "run" || action === "peek") {
      // Both jobs are safe to trigger: "run" only books what is already due, and "sync" is
      // limited to once every few minutes. Set CRON_SECRET to lock them down further.
      if (CRON_SECRET && req.headers.get("x-cron-secret") !== CRON_SECRET) throw new HttpError(401, "Not allowed");
      if (action === "run") return json(await run());
      if (action === "peek") return json(await peek());
      const { data: st } = await db.from("site_status").select("last_sync_at").maybeSingle();
      if (st?.last_sync_at && Date.now() - new Date(st.last_sync_at).getTime() < 5 * 60e3) {
        return json({ skipped: "synced less than 5 minutes ago" });
      }
      const synced = await sync();
      const waitlisted = await refreshWaitlisted().catch((e) => { console.error("waitlist check failed", e); return 0; });
      return json({ ...synced, waitlisted });
    }
    if (action === "start") return json(await start(body.email, body.redirect_to, body.username, body.invite));
    if (action === "digest") return json(await digest());
    // Safe to trigger: it only writes notes for members whose classes changed since last time.
    if (action === "coach") return json(await coach());
    if (action === "email_peek") return json(await emailPeek(body.token));
    if (action === "email_apply") return json(await emailApply(body.token));
    if (action === "push_key") return json({ key: (await getVapid()).publicKey });
    if (action === "feedback") return json(await feedback(req, body));
    if (action === "class_feed") return json(await classFeed(body.key, body.fresh === true));

    const me = await currentUser(req);
    switch (action) {
      case "link":
      case "refresh":
        return json(await linkAccount(me));
      case "request":
        return json(await requestClass(me, Number(body.slot_id), body.join_waitlist !== false));
      case "cancel":
        return json(await cancelClass(me, Number(body.slot_id)));
      case "digest_test":
        return json(await digestTest(me as Profile & { is_admin: boolean; daily_email: boolean }, body.kind));
      case "push_subscribe":
        return json(await pushSubscribe(me, body.subscription, body.device, body.quiet === true));
      case "push_unsubscribe":
        return json(await pushUnsubscribe(me, body.endpoint));
      case "push_test":
        return json(await pushTest(me as Profile & { is_admin: boolean }));
      case "streak_test":
        return json(await streakTest(me as Profile & { is_admin?: boolean }));
      case "open_reminder_test": {
        if (!(me as { is_admin?: boolean }).is_admin) throw new HttpError(403, "Only the admin can send a test.");
        const { data: c } = await db.from("classes").select("slot_id,name,starts_at,opens_at,instructor,room").is("removed_at", null)
          .gt("opens_at", new Date().toISOString()).order("opens_at").limit(1).maybeSingle();
        if (!c) throw new HttpError(404, "No upcoming class to use for the test.");
        return json({ via: await openReminder({ ...c, user_id: me.id, email: me.email } as DueReminder, true), class: c.name });
      }
      case "coach_me":
        return json(await coachMe(me));
      case "coach_admin":
        return json(await coachAdmin(me as { is_admin?: boolean }));
      case "set_login":
        return json(await setMononLogin(me, body.username));
      case "decide":
        return json(await decide(me, body.id, body.approve === true, body.redirect_to));
      case "remove_member":
        return json(await removeMember(me as Profile & { is_admin: boolean }, body.id));
      default:
        throw new HttpError(400, "Unknown action");
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    return json({ error: (e as Error).message ?? String(e) }, status);
  }
});
