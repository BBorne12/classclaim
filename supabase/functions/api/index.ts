// ClassClaim API — one Supabase Edge Function that does everything server-side:
//   cron jobs:   sync (refresh class list), run (book classes as their window opens)
//   public:      join (redeem an invite link)
//   signed-in:   link, refresh, request, cancel
//   admin:       invite
//
// Deploy with `supabase functions deploy api --no-verify-jwt` (auth is checked in here),
// or paste this file into the Supabase dashboard's Edge Function editor.

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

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
const APP_URL = Deno.env.get("APP_URL") ?? "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const EMAIL_FROM = Deno.env.get("EMAIL_FROM") ?? "";

const LOOKAHEAD_SECONDS = 75; // the per-minute job claims classes opening within this window
const RETRY_WINDOW_SECONDS = 40; // keep retrying this long after a window opens
const USER_AGENT = "ClassClaim/1.0 (self-hosted class booking helper)";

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
    role: num("role") ?? 0,
    rpId: num("rp_id"),
    token: num("token"),
    fullName,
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
// A cookie-keeping SuperSaaS session for one person.
class SuperSaaS {
  cookies = new Map<string, string>();
  page: ReturnType<typeof parseSchedulePage> | null = null;
  constructor(public email: string) {}

  private get loginUrl() {
    return SCHEDULE_URL.replace("/schedule/", "/schedule/login/");
  }

  async request(url: string, init: { method?: string; form?: Record<string, string>; ajax?: boolean } = {}) {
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
    const r = await this.request(SCHEDULE_URL);
    this.page = parseSchedulePage(r.html);
    return this.page;
  }

  async login() {
    await this.request(this.loginUrl);
    await this.request(this.loginUrl, { method: "POST", form: { name: this.email, remember: "-" } });
    const page = await this.loadSchedule();
    if (!page.role || !page.fullName) {
      throw new Error("SuperSaaS did not accept this email. Make sure you have an account on the schedule site.");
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

  async findBookingId(slotId: number): Promise<number | null> {
    if (!this.page?.rpId) await this.loadSchedule();
    const p = this.page!;
    const r = await this.request(`/ajax/cap_slot/${p.rpId}?slot=${slotId}&token=${p.token}`, { ajax: true });
    let data: { b?: unknown[][] };
    try { data = JSON.parse(r.html); } catch { return null; }
    const me = this.email.toLowerCase();
    const row = (data.b ?? []).find((b) => b.some((v) => typeof v === "string" && v.toLowerCase() === me));
    return row ? Number(row[0]) : null;
  }

  async cancel(slotId: number): Promise<{ ok: boolean; message: string }> {
    const bookingId = await this.findBookingId(slotId);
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
// sync: refresh the class list, record changes, create requests from weekly rules

async function sync() {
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
      .in("slot_id", ids).in("status", ["scheduled"]).select("user_id, slot_id");
    await notifyRemoved(hit ?? [], removed);
  }
  const restoredIds = changes.filter((c) => c.kind === "restored").map((c) => c.slot_id as number);
  if (restoredIds.length) {
    await db.from("requests").update({ status: "scheduled", message: null, completed_at: null })
      .in("slot_id", restoredIds).eq("status", "class_removed");
  }
  if (changes.length) await db.from("class_changes").insert(changes);

  const { data: created } = await db.rpc("materialize_rules");
  await db.from("site_status").upsert({
    id: 1, last_sync_at: now, last_sync_ok: true, last_sync_error: null,
    lead_hours: page.leadHours, open_minutes: page.openTimes.slice(0, 7), class_count: fresh.length,
  });
  return { classes: fresh.length, changes: changes.length, removed: removed.length, newRequests: created ?? 0 };
}

async function notifyRemoved(hits: { user_id: string; slot_id: number }[], removed: { slot_id: number; name: string; starts_at: string }[]) {
  if (!hits.length) return;
  const { data: people } = await db.from("profiles").select("id,email,notify_email").in("id", [...new Set(hits.map((h) => h.user_id))]);
  for (const h of hits) {
    const p = people?.find((x) => x.id === h.user_id);
    const c = removed.find((x) => x.slot_id === h.slot_id);
    if (p?.notify_email && c) {
      await notify(p.email, `Class removed: ${c.name}`, `${c.name} on ${fmtWhen(c.starts_at)} was removed from the schedule, so it won't be booked.`);
    }
  }
}

// ---------------------------------------------------------------------------
// run: book every scheduled request whose window opens within the next minute

type Req = { id: string; user_id: string; slot_id: number; join_waitlist: boolean };
type Klass = { slot_id: number; name: string; starts_at: string; opens_at: string };
type Profile = { id: string; email: string; full_name: string | null; notify_email: boolean };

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

  const status = last.ok ? (last.waitlisted ? "waitlisted" : "booked") : "failed";
  const booking_id = last.ok ? await ss.findBookingId(r.slot_id).catch(() => null) : null;
  await finish(r, { status, booking_id, message: last.message || null });
  if (person.notify_email) {
    const what = status === "booked" ? "You're booked" : status === "waitlisted" ? "You're on the waitlist" : "Booking failed";
    await notify(person.email, `${what}: ${k.name}`,
      `${what} for ${k.name} on ${fmtWhen(k.starts_at)}.${last.message ? `\n\nSuperSaaS said: ${last.message}` : ""}`);
  }
  return { status, message: last.message };
}

async function run() {
  await db.rpc("tidy_requests");
  const { data: claimed, error } = await db.rpc("claim_due_requests", { lookahead_seconds: LOOKAHEAD_SECONDS });
  if (error) throw error;
  const due = (claimed ?? []) as Req[];
  if (!due.length) return { processed: 0 };

  const [{ data: people }, { data: klasses }] = await Promise.all([
    db.from("profiles").select("id,email,full_name,notify_email").in("id", [...new Set(due.map((r) => r.user_id))]),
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
    const ss = new SuperSaaS(person.email);
    try {
      await ss.login(); // log in before the window opens so the booking itself is instant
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
  return { processed: results.reduce((a, b) => a + b, 0) };
}

// ---------------------------------------------------------------------------
// Signed-in actions

async function linkAccount(me: Profile) {
  const ss = new SuperSaaS(me.email);
  const page = await ss.login();
  await db.from("profiles").update({ full_name: page.fullName, linked_at: new Date().toISOString() }).eq("id", me.id);
  await reconcile(me.id, page.mine);
  return { full_name: page.fullName, mine: page.mine };
}

// Bring our records in line with what SuperSaaS says this person is registered for.
async function reconcile(userId: string, mine: number[]) {
  const now = new Date().toISOString();
  const { data: reqs } = await db.from("requests").select("id,slot_id,status").eq("user_id", userId);
  const { data: upcoming } = await db.from("classes").select("slot_id").in("slot_id", mine.length ? mine : [-1]).gt("starts_at", now);
  const upcomingIds = new Set((upcoming ?? []).map((c) => c.slot_id));
  for (const r of reqs ?? []) {
    const has = mine.includes(r.slot_id);
    if (has && ["scheduled", "failed", "cancelled", "skipped"].includes(r.status)) {
      await db.from("requests").update({ status: "booked", message: "Registered on SuperSaaS.", completed_at: now }).eq("id", r.id);
    } else if (!has && ["booked", "waitlisted"].includes(r.status)) {
      const { data: k } = await db.from("classes").select("starts_at").eq("slot_id", r.slot_id).single();
      if (k && k.starts_at > now) {
        await db.from("requests").update({ status: "cancelled", message: "No longer registered on SuperSaaS.", completed_at: now }).eq("id", r.id);
      }
    }
  }
  const tracked = new Set((reqs ?? []).map((r) => r.slot_id));
  const extra = [...upcomingIds].filter((id) => !tracked.has(id));
  if (extra.length) {
    await db.from("requests").insert(extra.map((slot_id) => ({
      user_id: userId, slot_id, status: "booked", message: "Booked directly on SuperSaaS.", completed_at: now,
    })));
  }
}

async function requestClass(me: Profile, slotId: number, joinWaitlist: boolean) {
  const { data: k } = await db.from("classes").select("slot_id,name,starts_at,opens_at,removed_at").eq("slot_id", slotId).single();
  if (!k || k.removed_at) throw new HttpError(404, "That class isn't on the schedule anymore.");
  if (new Date(k.starts_at) <= new Date()) throw new HttpError(400, "That class has already started.");

  const { data: existing } = await db.from("requests").select("*").eq("user_id", me.id).eq("slot_id", slotId).maybeSingle();
  if (existing && ["booked", "waitlisted", "in_progress"].includes(existing.status)) return { status: existing.status };
  const { data: r, error } = await db.from("requests").upsert({
    ...(existing ? { id: existing.id } : {}), user_id: me.id, slot_id: slotId, join_waitlist: joinWaitlist,
    status: "scheduled", message: null, completed_at: null, booking_id: null,
  }, { onConflict: "user_id,slot_id" }).select().single();
  if (error) throw error;

  if (new Date(k.opens_at) > new Date()) return { status: "scheduled", opens_at: k.opens_at };

  // Window is already open: book right now.
  const { data: claimed } = await db.from("requests").update({ status: "in_progress", claimed_at: new Date().toISOString() })
    .eq("id", r.id).eq("status", "scheduled").select().single();
  if (!claimed) return { status: "in_progress" };
  if (!me.full_name) await linkAccount(me).then((x) => (me.full_name = x.full_name));
  const ss = new SuperSaaS(me.email);
  await ss.login();
  return await bookOne(ss, me, claimed as Req, k as Klass, { waitForOpen: false });
}

async function cancelClass(me: Profile, slotId: number) {
  const { data: r } = await db.from("requests").select("*").eq("user_id", me.id).eq("slot_id", slotId).maybeSingle();
  const now = new Date().toISOString();
  if (r && r.status === "scheduled") {
    await db.from("requests").update({ status: "skipped", completed_at: now, message: "You turned off auto-booking for this class." }).eq("id", r.id);
    return { status: "skipped" };
  }
  const ss = new SuperSaaS(me.email);
  await ss.login();
  if (!ss.page!.mine.includes(slotId)) {
    if (r) await db.from("requests").update({ status: "cancelled", completed_at: now, message: "Not registered on SuperSaaS." }).eq("id", r.id);
    return { status: "cancelled" };
  }
  const result = await ss.cancel(slotId);
  if (!result.ok) throw new HttpError(502, result.message);
  const patch = { status: "cancelled", completed_at: now, message: "Cancelled from ClassClaim." };
  if (r) await db.from("requests").update(patch).eq("id", r.id);
  else await db.from("requests").insert({ user_id: me.id, slot_id: slotId, ...patch });
  return { status: "cancelled" };
}

// ---------------------------------------------------------------------------
// Invites

async function join(code: unknown, email: unknown, redirectTo: unknown) {
  if (typeof code !== "string" || !code) throw new HttpError(400, "This invite link is missing its code.");
  if (!isEmail(email)) throw new HttpError(400, "Please enter a valid email address.");
  const addr = email.trim().toLowerCase();

  const { data: invite } = await db.from("invites").select("*").eq("code", code).maybeSingle();
  if (!invite || invite.uses >= invite.max_uses || (invite.expires_at && new Date(invite.expires_at) < new Date())) {
    throw new HttpError(403, "This invite link is no longer valid. Ask for a new one.");
  }
  const { data: already } = await db.from("profiles").select("id").eq("email", addr).maybeSingle();
  if (already) return { status: "exists" };

  // Make sure SuperSaaS knows this email before inviting it.
  try {
    await new SuperSaaS(addr).login();
  } catch {
    throw new HttpError(400, "SuperSaaS doesn't recognize that email. Sign up on the class schedule site first, then try again.");
  }

  const { data: ok } = await db.rpc("consume_invite", { invite_code: code });
  if (!ok) throw new HttpError(403, "This invite link is no longer valid. Ask for a new one.");
  const { error } = await db.auth.admin.createUser({ email: addr, email_confirm: true });
  if (error && !/already/i.test(error.message)) throw new HttpError(500, error.message);
  return { status: "joined", session: await sessionFor(addr) };
}

// ---------------------------------------------------------------------------
// Email-only sign-in, like the class site itself: anyone with an account (they joined through an
// invite) signs in on a device by entering their email once. The session then stays on that device.

async function sessionFor(addr: string) {
  const { data, error } = await db.auth.admin.generateLink({ type: "magiclink", email: addr }); // sends no email
  if (error) throw new HttpError(500, error.message);
  // A throwaway client, so the shared service client never picks up a user's session.
  const temp = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: v, error: vErr } = await temp.auth.verifyOtp({ token_hash: data.properties.hashed_token, type: "magiclink" });
  if (vErr || !v.session) throw new HttpError(500, vErr?.message ?? "Could not start a session.");
  return { access_token: v.session.access_token, refresh_token: v.session.refresh_token };
}

async function signIn(email: unknown) {
  if (!isEmail(email)) throw new HttpError(400, "Please enter a valid email address.");
  const addr = email.trim().toLowerCase();
  const { data: profile } = await db.from("profiles").select("id").eq("email", addr).maybeSingle();
  if (!profile) throw new HttpError(404, "There's no account for that email yet. You'll need an invite link.");
  return { session: await sessionFor(addr) };
}

async function createInvite(me: Profile & { is_admin: boolean }, body: Record<string, unknown>) {
  if (!me.is_admin) throw new HttpError(403, "Only admins can create invites.");
  const maxUses = Math.min(Math.max(Number(body.max_uses) || 1, 1), 100);
  const days = Number(body.days) || 0;
  const { data, error } = await db.from("invites").insert({
    created_by: me.id, note: typeof body.note === "string" ? body.note.slice(0, 120) : null, max_uses: maxUses,
    expires_at: days > 0 ? new Date(Date.now() + days * 86400_000).toISOString() : null,
  }).select().single();
  if (error) throw error;
  return data;
}

// ---------------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  try {
    const body = await req.json().catch(() => ({}));
    const action = body.action as string;

    if (action === "sync" || action === "run") {
      // Both jobs are safe to trigger: "run" only books what is already due, and "sync" is
      // limited to once every few minutes. Set CRON_SECRET to lock them down further.
      if (CRON_SECRET && req.headers.get("x-cron-secret") !== CRON_SECRET) throw new HttpError(401, "Not allowed");
      if (action === "run") return json(await run());
      const { data: st } = await db.from("site_status").select("last_sync_at").maybeSingle();
      if (st?.last_sync_at && Date.now() - new Date(st.last_sync_at).getTime() < 5 * 60e3) {
        return json({ skipped: "synced less than 5 minutes ago" });
      }
      return json(await sync());
    }
    if (action === "join") return json(await join(body.code, body.email, body.redirect_to));
    if (action === "signin") return json(await signIn(body.email));

    const me = await currentUser(req);
    switch (action) {
      case "link":
      case "refresh":
        return json(await linkAccount(me));
      case "request":
        return json(await requestClass(me, Number(body.slot_id), body.join_waitlist !== false));
      case "cancel":
        return json(await cancelClass(me, Number(body.slot_id)));
      case "invite":
        return json(await createInvite(me, body));
      default:
        throw new HttpError(400, "Unknown action");
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    return json({ error: (e as Error).message ?? String(e) }, status);
  }
});
