// Data layer: talks to Supabase when configured, otherwise runs a local demo.

const SUPABASE_JS = "https://esm.sh/@supabase/supabase-js@2.46.1";

export async function createBackend(cfg) {
  // Add ?demo to the address to try the app with pretend bookings.
  if (!cfg.supabaseUrl || !cfg.supabaseAnonKey || new URLSearchParams(location.search).has("demo")) return createDemoBackend();
  const { createClient } = await import(SUPABASE_JS);
  // Phones drop connections when the screen sleeps; never let a request hang forever.
  const fetchWithTimeout = (input, init = {}) =>
    fetch(input, init.signal ? init : { ...init, signal: AbortSignal.timeout(75e3) });
  // Sign-in lock kept inside this page only. The library's default lock is shared by every
  // ClassClaim tab (and the installed app) and waits forever, so one tab frozen in the
  // background on a phone could leave every new load stuck on the spinner.
  let lockChain = Promise.resolve();
  const pageLock = (_name, _timeout, fn) => {
    const run = lockChain.then(() => fn());
    lockChain = run.catch(() => {});
    return run;
  };
  const sb = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, { global: { fetch: fetchWithTimeout }, auth: { lock: pageLock } });
  const appUrl = location.origin + location.pathname;

  const q = async (promise) => {
    const { data, error } = await promise;
    if (error) throw new Error(error.message);
    return data;
  };
  const call = async (action, payload = {}) => {
    const { data, error } = await sb.functions.invoke("api", { body: { action, ...payload } });
    if (error) {
      let msg = error.message;
      try {
        const body = await error.context.json();
        if (body?.error) msg = body.error;
      } catch { /* keep generic message */ }
      throw new Error(msg);
    }
    return data;
  };
  const fetchAll = async (build) => {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const page = await q(build().range(from, from + 999));
      out.push(...page);
      if (page.length < 1000) return out;
    }
  };

  return {
    mode: "live",
    async getSession() {
      const { data } = await sb.auth.getSession();
      return data.session;
    },
    onAuthChange(cb) {
      sb.auth.onAuthStateChange((_event, session) => cb(session));
    },
    // Welcome screen: sends a sign-in link if approved, otherwise files or reports an access request.
    start: (email, username, invite) => call("start", { email, username: username || undefined, invite: invite || undefined, redirect_to: appUrl }),
    signOut: () => sb.auth.signOut(),
    verifyCode: async (email, token) => { const { error } = await sb.auth.verifyOtp({ email, token, type: "email" }); if (error) throw error; },

    async load() {
      const { data: { user } } = await sb.auth.getUser();
      const since = new Date(Date.now() - 8 * 86400e3).toISOString();
      const changesSince = new Date(Date.now() - 30 * 86400e3).toISOString();
      const [profile, classes, requests, rules, changes, status, pending, settings, ahead, reminders, reminderRules, history, newBadges, limits, coach, coachSkips, classDays, invitees, quotas] = await Promise.all([
        q(sb.from("profiles").select("*").eq("id", user.id).single()),
        fetchAll(() => sb.from("classes").select("*").gte("starts_at", since).order("starts_at").order("slot_id")),
        fetchAll(() => sb.from("requests").select("*").eq("user_id", user.id).order("created_at")),
        q(sb.from("rules").select("*").eq("user_id", user.id).order("weekday").order("local_time")),
        q(sb.from("class_changes").select("*").gte("detected_at", changesSince)
          .order("detected_at", { ascending: false }).limit(300)),
        q(sb.from("site_status").select("*").maybeSingle()),
        // Only the admin can see these; for everyone else this is empty.
        q(sb.from("access_requests").select("id").eq("status", "pending")),
        q(sb.from("app_settings").select("*").maybeSingle()),
        // How many ClassClaim members are ahead of you on each waitlist (extra info; never blocks loading).
        q(sb.rpc("waitlist_ahead")).catch(() => []),
        // "Remind me when it opens" (one-time and weekly).
        q(sb.from("open_reminders").select("*").eq("user_id", user.id).neq("status", "sent")).catch(() => []),
        q(sb.from("reminder_rules").select("*").eq("user_id", user.id).order("weekday").order("local_time")).catch(() => []),
        // Class history for badges and the streak (extra; never blocks loading).
        q(sb.rpc("my_class_history")).catch(() => []),
        q(sb.from("badge_awards").select("badge,level,awarded_at").eq("user_id", user.id).eq("quiet", false)
          .gte("awarded_at", new Date(Date.now() - 3 * 86400e3).toISOString())).catch(() => []),
        // Popular class limits: counts and your place in line (extra; never blocks loading).
        q(sb.rpc("limits_status")).catch(() => []),
        // The AI coach's notes for this member (extra; never blocks loading).
        q(sb.from("coach_notes").select("notes,generated_at").eq("user_id", user.id).maybeSingle()).catch(() => null),
        q(sb.from("coach_skips").select("*").eq("user_id", user.id).order("created_at")).catch(() => []),
        // Every date with classes, so holiday closures don't break streaks (extra; never blocks loading).
        q(sb.rpc("class_days")).catch(() => null),
        // Friends who joined from this member's invite link (extra; never blocks loading).
        q(sb.rpc("my_invitees")).catch(() => []),
        // Which classes count toward the weekly limit (extra; null hides it, the database still applies the rules).
        q(sb.rpc("class_quotas")).catch(() => null),
      ]);
      return { profile, classes, requests, rules, changes, status, pending, settings: settings ?? {}, ahead: ahead ?? [],
        reminders: reminders ?? [], reminderRules: reminderRules ?? [], history: history ?? [], newBadges: newBadges ?? [], limits: limits ?? [], coach: coach ?? null, coachSkips: coachSkips ?? [], classDays, invitees: invitees ?? [], quotas };
    },

    link: () => call("link"),
    setMononLogin: (username) => call("set_login", { username }),
    sendFeedback: (msg) => call("feedback", msg),
    syncNow: () => call("sync"),
    setDailyEmail: (id, value) => q(sb.from("profiles").update({ daily_email: value }).eq("id", id)),
    setMorningEmail: (id, value) => q(sb.from("profiles").update({ morning_email: value }).eq("id", id)),
    setShowSupport: (value) => q(sb.from("app_settings").update({ show_support: value, updated_at: new Date().toISOString() }).eq("id", 1)),
    setCoachEnabled: (value) => q(sb.from("app_settings").update({ coach_enabled: value, updated_at: new Date().toISOString() }).eq("id", 1)),
    // Save what the member is after, then have the coach write fresh notes right away.
    async setCoachGoals(id, goals) {
      await q(sb.from("profiles").update({ coach_goals: goals }).eq("id", id));
      if (goals.length) await call("coach_me").catch(() => null);
    },
    // "Not for me" on a coach suggestion; the coach then writes a replacement.
    async addCoachSkip(skip) {
      const { error } = await sb.from("coach_skips").insert(skip);
      if (error && error.code !== "23505") throw new Error(error.message); // 23505: already hidden
      await call("coach_me").catch(() => null);
    },
    async removeCoachSkip(id) {
      await q(sb.from("coach_skips").delete().eq("id", id));
      await call("coach_me").catch(() => null);
    },
    sendTestDigest: (kind = "evening") => call("digest_test", { kind }),
    emailPeek: (token) => call("email_peek", { token }),
    emailApply: (token) => call("email_apply", { token }),
    setBookingPaused: (value) => q(sb.from("app_settings").update({ booking_paused: value, updated_at: new Date().toISOString() }).eq("id", 1)),
    setRequireApproval: (value) => q(sb.from("app_settings").update({ require_approval: value, updated_at: new Date().toISOString() }).eq("id", 1)),
    removeMember: (id) => call("remove_member", { id }),
    adminStats: () => q(sb.rpc("admin_stats")),
    coachAdmin: () => call("coach_admin"),
    adminInsights: () => q(sb.rpc("admin_insights")),
    async adminLimits() {
      const [d, s, quotas] = await Promise.all([q(sb.rpc("admin_limits")), q(sb.from("app_settings").select("total_limit").eq("id", 1).single()), q(sb.rpc("class_quotas"))]);
      return { ...d, total_limit: s.total_limit, quotas };
    },
    setTotalLimit: (value) => q(sb.from("app_settings").update({ total_limit: value, updated_at: new Date().toISOString() }).eq("id", 1)),
    // Admin: whether a class counts toward the weekly limit ("free", "counts" or "auto").
    setClassQuota: (name, weekday, time, mode) => q(sb.rpc("set_class_quota", { p_name: name, p_weekday: weekday, p_time: time, p_mode: mode })),
    setClassLimit: (name, weekday, time, on) => q(sb.rpc("set_class_limit", { p_name: name, p_weekday: weekday, p_time: time, p_on: on })),
    // Admin: a past class removed from the schedule by mistake was held after all.
    classHappened: (slot_id) => q(sb.rpc("admin_class_happened", { p_slot: slot_id })),
    setPopularShare: (value) => q(sb.from("app_settings").update({ popular_share: value, updated_at: new Date().toISOString() }).eq("id", 1)),
    setWeeklyLimit: (value) => q(sb.from("app_settings").update({ weekly_limit: value, updated_at: new Date().toISOString() }).eq("id", 1)),
    joinLimitLine: (x) => q(sb.from("limit_waits").insert(x)),
    leaveLimitLine: (x) => q(sb.from("limit_waits").delete().eq("class_name", x.class_name).eq("weekday", x.weekday).eq("local_time", x.local_time)),
    confirmRules: (ids = null) => q(sb.rpc("confirm_rules", { rule_ids: ids })),
    setTrusted: (uid, value) => q(sb.rpc("set_trusted", { uid, value })),
    setConfirmEmail: (id, value) => q(sb.from("profiles").update({ confirm_email: value }).eq("id", id)),
    pushKey: () => call("push_key"),
    pushSubscribe: (subscription, device, quiet = false) => call("push_subscribe", { subscription, device, quiet }),
    pushUnsubscribe: (endpoint) => call("push_unsubscribe", { endpoint }),
    pushTest: () => call("push_test"),
    streakTest: () => call("streak_test"),
    requestClass: (slot_id, join_waitlist) => call("request", { slot_id, join_waitlist }),
    cancelClass: (slot_id) => call("cancel", { slot_id }),
    setRequestStatus: (id, status) => q(sb.from("requests").update({ status }).eq("id", id)),
    addRule: (rule) => q(sb.from("rules").insert(rule).select().single()),
    updateRule: (id, patch) => q(sb.from("rules").update(patch).eq("id", id)),
    deleteRule: (id) => q(sb.from("rules").delete().eq("id", id)),
    // One-time reminder: set (or set again after cancelling), and cancel.
    async addReminder(slot_id) {
      const old = await q(sb.from("open_reminders").select("id").eq("slot_id", slot_id).maybeSingle());
      return old ? q(sb.from("open_reminders").update({ status: "pending" }).eq("id", old.id))
        : q(sb.from("open_reminders").insert({ slot_id }));
    },
    cancelReminder: (id) => q(sb.from("open_reminders").update({ status: "cancelled" }).eq("id", id)),
    addReminderRule: (rule) => q(sb.from("reminder_rules").insert(rule).select().single()),
    deleteReminderRule: (id) => q(sb.from("reminder_rules").delete().eq("id", id)),
    openReminderTest: () => call("open_reminder_test"),
    setNotify: (id, value) => q(sb.from("profiles").update({ notify_email: value }).eq("id", id)),
    listAccessRequests: () => q(sb.from("access_requests").select("*").order("created_at", { ascending: false }).limit(100)),
    decideRequest: (id, approve) => call("decide", { id, approve, redirect_to: appUrl }),
    listMembers: () => q(sb.from("profiles").select("*").order("created_at", { ascending: false })),
  };
}

// ---------------------------------------------------------------------------
// Demo mode: a real schedule snapshot, shifted to the current week, with
// bookings kept in this browser only.

function createDemoBackend() {
  const KEY = "classclaim-demo-v1";
  let data = null;
  let authCb = () => {};
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
  const save = () => localStorage.setItem(KEY, JSON.stringify({ requests: data.requests, rules: data.rules, reminders: data.reminders, reminderRules: data.reminderRules, limitWaits: data.limitWaits }));
  const fakeNow = new URLSearchParams(location.search).get("now"); // ?demo&now=… pretends it's that moment
  const now = () => (fakeNow ? new Date(fakeNow) : new Date());

  const shiftDate = (ymd, days) => {
    const d = new Date(ymd + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const shiftIso = (iso, days) => new Date(new Date(iso).getTime() + days * 86400e3).toISOString();

  async function ensure() {
    if (data) return;
    const demo = await (await fetch("./demo-data.json")).json();
    const weeks = Math.max(0, Math.floor((Date.now() - new Date(demo.generated_at).getTime()) / (7 * 86400e3)));
    const days = weeks * 7;
    const classes = demo.classes.map((c) => ({
      ...c,
      starts_at: shiftIso(c.starts_at, days),
      ends_at: shiftIso(c.ends_at, days),
      opens_at: shiftIso(c.opens_at, days),
      local_date: shiftDate(c.local_date, days),
    }));
    const saved = JSON.parse(localStorage.getItem(KEY) || "null");
    const upcoming = classes.filter((c) => new Date(c.starts_at) > now());
    const sample = (i) => upcoming[Math.min(i, upcoming.length - 1)];
    data = {
      classes,
      profile: { id: "demo", email: "you@example.com", full_name: "Demo Member", is_admin: new URLSearchParams(location.search).get("demo") === "admin", daily_email: true, morning_email: false, notify_email: true, linked_at: now().toISOString() },
      requests: saved?.requests ?? [],
      rules: saved?.rules ?? [],
      reminders: saved?.reminders ?? [],
      reminderRules: saved?.reminderRules ?? [],
      limitWaits: saved?.limitWaits ?? [],
      limited: pickLimited(classes),
      access: [
        { id: "a1", email: "sam@example.com", full_name: "Sam Rivera", status: "pending", invited_by: "demo", created_at: new Date(Date.now() - 2 * 3600e3).toISOString() },
        { id: "a2", email: "jo@example.com", full_name: "Jo Kim", supersaas_login: "jokim22", status: "pending", created_at: new Date(Date.now() - 27 * 3600e3).toISOString() },
      ],
      status: { last_sync_at: new Date(Date.now() - 12 * 60e3).toISOString(), last_sync_ok: true, lead_hours: demo.lead_hours, class_count: classes.length },
      changes: upcoming.length > 40 ? [
        { id: 1, slot_id: sample(12).slot_id, class_name: sample(12).name, starts_at: sample(12).starts_at, kind: "instructor", old_value: "Sam", new_value: sample(12).instructor, detected_at: new Date(Date.now() - 3 * 3600e3).toISOString(), sample: true },
        { id: 2, slot_id: -1, class_name: sample(30).name, starts_at: sample(30).starts_at, kind: "removed", old_value: null, new_value: null, detected_at: new Date(Date.now() - 26 * 3600e3).toISOString(), sample: true },
      ] : [],
    };
    materialize();
  }

  // Popular class limits in the demo: the real ones if this week's schedule has them, otherwise
  // two busy classes. Pretend other members hold weekly spots: the first class is full, the rest have room.
  const keyOf = (n, w, t) => `${n.trim().toLowerCase()}|${w}|${t}`;
  function pickLimited(classes) {
    const want = [["cycle", 6, "08:30"], ["strictly strength", 6, "09:30"], ["aqua tabata", 5, "09:30"], ["strictly strength", 6, "10:30"]];
    const seen = new Map();
    for (const c of classes) if (!c.removed_at) seen.set(keyOf(c.name, c.weekday, c.local_time), c);
    let hits = want.map(([n, w, t]) => seen.get(`${n}|${w}|${t}`)).filter(Boolean);
    if (hits.length < 2) hits = [...seen.values()].filter((c) => c.capacity >= 20).sort((a, b) => b.booked / b.capacity - a.booked / a.capacity).slice(0, 2);
    return hits.map((c, i) => ({ n: c.name, w: c.weekday, t: c.local_time, othersFull: i === 0 }));
  }
  const settingsNow = () => data.settings ?? {};
  function limitStatus(l) {
    const k = keyOf(l.n, l.w, l.t);
    const sessions = data.classes.filter((c) => !c.removed_at && keyOf(c.name, c.weekday, c.local_time) === k);
    const capacity = Math.max(0, ...sessions.filter((c) => new Date(c.starts_at) > now()).map((c) => c.capacity || 0)) || sessions.at(-1)?.capacity || 20;
    const cap = Math.max(1, Math.floor(capacity * (settingsNow().popular_share ?? 50) / 100));
    const weekly = l.othersFull ? cap : Math.max(0, cap - 3);
    const w = data.limitWaits.find((x) => keyOf(x.class_name, x.weekday, x.local_time) === k);
    const slots = {};
    for (const c of sessions) if (new Date(c.opens_at) > now()) slots[String(c.slot_id)] = cap - weekly - (l.othersFull ? 0 : 1);
    return { n: l.n, w: l.w, t: l.t, room: { cap, weekly, held: 0, ahead: 0, oneoff: 0, free: cap - weekly }, line: l.othersFull ? 2 + (w ? 1 : 0) : 0,
      mine: w ? { since: w.created_at, offered_at: null, expires_at: null, pos: 3 } : null, slots };
  }
  // Which classes count toward the weekly limit, from how full the demo's classes are.
  function quotaList() {
    const seen = new Map();
    for (const c of data.classes) if (!c.removed_at && c.capacity > 0) {
      const k = keyOf(c.name, c.weekday, c.local_time);
      seen.set(k, Math.max(seen.get(k) ?? 0, c.booked / c.capacity));
    }
    return [...seen].map(([k, fill]) => {
      const [n, w, t] = k.split("|");
      const filled = fill >= 1 ? 3 : fill >= 0.85 ? 1 : 0, o = data.quotaChoice?.[k] ?? null;
      return { n, w: Number(w), t, held: 4, filled, o, counts: !!limitFor(n, Number(w), t) || (o ? o === "counts" : filled > 1) };
    });
  }
  const demoCounts = (r) => quotaList().find((x) => keyOf(x.n, x.w, x.t) === keyOf(r.class_name, r.weekday, r.local_time))?.counts ?? true;
  const limitFor = (n, w, t) => data.limited.find((l) => keyOf(l.n, l.w, l.t) === keyOf(n, w, t));

  // Pretend class history for the Badges page: the coming week's real classes, moved back 1 to 8 weeks,
  // three a week of mixed types (one week skipped, so the streak isn't endless), plus anything booked in the demo.
  function demoHistory() {
    const row = (c, back, extra = {}) => ({ s: shiftIso(c.starts_at, -back), d: shiftDate(c.local_date, -back), t: c.local_time, w: c.weekday,
      n: c.name, i: c.instructor, f: c.format, st: "booked", cv: null, ca: null, r: false, ...extra });
    const t0 = now().getTime();
    const week = data.classes.filter((c) => !c.removed_at && new Date(c.starts_at).getTime() > t0 && new Date(c.starts_at).getTime() < t0 + 7 * 86400e3);
    const byFormat = (f) => week.filter((c) => c.format === f);
    const out = [];
    for (let k = 1; k <= 8; k++) {
      if (k === 6) continue;
      for (const f of [1, 4, k % 2 ? 2 : k % 4 ? 10 : 14]) {
        const list = byFormat(f);
        if (list.length) out.push(row(list[(k * 3 + f) % list.length], k * 7));
      }
    }
    const gave = byFormat(1).slice(0, 2);
    for (const c of gave) {
      const s = shiftIso(c.starts_at, -14);
      out.push(row(c, 14, { st: "cancelled", cv: "app", ca: new Date(new Date(s).getTime() - 26 * 3600e3).toISOString() }));
    }
    for (const r of data.requests.filter((r) => ["booked", "cancelled"].includes(r.status))) {
      const c = data.classes.find((c) => c.slot_id === r.slot_id);
      if (c) out.push(row(c, 0, { st: r.status, cv: r.cancelled_via ?? (r.status === "cancelled" ? "app" : null), ca: r.completed_at ?? null }));
    }
    return out;
  }

  // A pretend coach line, built from the demo's own classes (the real ones come from Claude).
  function demoCoach() {
    const t0 = now().getTime();
    const wd = (c) => ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][c.weekday];
    const tm = (c) => { const [h, m] = c.local_time.split(":").map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };
    const mine = new Set(data.requests.map((r) => r.slot_id));
    const hidden = (c) => (data.coachSkips ?? []).some((k) => k.kind === "class" ? k.class_name.toLowerCase() === c.name.toLowerCase()
      : k.weekday === c.weekday && k.local_time === c.local_time);
    const soon = data.classes.filter((c) => !c.removed_at && !mine.has(c.slot_id) && !hidden(c) && new Date(c.starts_at).getTime() > t0 + 86400e3
      && new Date(c.starts_at).getTime() < t0 + 5 * 86400e3 && (c.capacity ?? 0) - (c.booked ?? 0) > 5);
    const strength = soon.find((c) => c.format === 4);
    const notes = [{
      line: "Five weeks in a row now, and this week is already on track.",
      more: "Two more classes gets you the Strength Week badge.",
      heads_up: null, heads_up_slot: null,
      suggestion: strength ? `${strength.name} with ${strength.instructor || "the instructor"} on ${wd(strength)} at ${tm(strength)} would count toward it.` : null,
      suggestion_slot: strength?.slot_id ?? null,
    }];
    return { notes, generated_at: `demo-${new Date(t0).toDateString()}-${(data.coachSkips ?? []).length}` };
  }

  function materialize() {
    for (const r of data.rules.filter((r) => r.active)) {
      for (const c of data.classes) {
        if (c.removed_at || new Date(c.starts_at) <= now()) continue;
        if (c.name.toLowerCase() !== r.class_name.toLowerCase() || c.weekday !== r.weekday || c.local_time !== r.local_time) continue;
        if (data.requests.some((q) => q.slot_id === c.slot_id)) continue;
        data.requests.push({ id: uid(), user_id: "demo", slot_id: c.slot_id, rule_id: r.id, join_waitlist: r.join_waitlist, status: "scheduled", message: null, created_at: now().toISOString() });
      }
    }
    for (const r of data.reminderRules) {
      for (const c of data.classes) {
        if (c.removed_at || new Date(c.opens_at) <= now()) continue;
        if (c.name.toLowerCase() !== r.class_name.toLowerCase() || c.weekday !== r.weekday || c.local_time !== r.local_time) continue;
        if (data.reminders.some((x) => x.slot_id === c.slot_id)) continue;
        data.reminders.push({ id: uid(), user_id: "demo", slot_id: c.slot_id, rule_id: r.id, status: "pending", created_at: now().toISOString() });
      }
    }
    save();
  }

  function bookNow(req, cls) {
    const full = cls.booked >= cls.capacity;
    if (full && !req.join_waitlist) {
      Object.assign(req, { status: "failed", message: "The class was full and joining the waitlist is turned off." });
    } else if (full) {
      cls.waitlist += 1;
      Object.assign(req, { status: "waitlisted", message: "Demo: added to the waitlist." });
    } else {
      cls.booked += 1;
      Object.assign(req, { status: "booked", message: "Demo: booked instantly." });
    }
    req.completed_at = now().toISOString();
  }

  const clone = (x) => JSON.parse(JSON.stringify(x));

  return {
    mode: "demo",
    async getSession() { return { demo: true }; },
    onAuthChange(cb) { authCb = cb; },
    async start() { return { status: "link_sent" }; },
    async verifyCode() { throw new Error("Codes don't work in the demo."); },
    async signOut() { localStorage.removeItem(KEY); data = null; authCb({ demo: true }); },
    async load() {
      await ensure();
      // Pretend the booking job ran for anything whose window has opened.
      for (const r of data.requests.filter((r) => r.status === "scheduled")) {
        const c = data.classes.find((c) => c.slot_id === r.slot_id);
        if (c && new Date(c.opens_at) <= now() && new Date(c.starts_at) > now()) bookNow(r, c);
      }
      // Pretend reminders went out for anything that has opened.
      for (const x of data.reminders.filter((x) => x.status === "pending")) {
        const c = data.classes.find((c) => c.slot_id === x.slot_id);
        if (c && new Date(c.opens_at) <= now()) x.status = "sent";
      }
      save();
      return clone({ profile: data.profile, classes: data.classes, requests: data.requests, rules: data.rules, changes: data.changes, status: data.status,
        reminders: data.reminders.filter((x) => x.status !== "sent"), reminderRules: data.reminderRules,
        pending: data.access.filter((r) => r.status === "pending"), settings: data.settings ?? { show_support: false, require_approval: false },
        ahead: data.requests.filter((r) => r.status === "waitlisted").map((r) => ({ slot_id: r.slot_id, ahead: r.slot_id % 3 })),
        history: demoHistory(), limits: data.limited.map(limitStatus), quotas: quotaList(), coach: demoCoach(), coachSkips: data.coachSkips ?? [],
        invitees: [{ name: "Riley", joined: new Date(Date.now() - 20 * 86400e3).toISOString() }] });
    },
    async link() { return { full_name: data.profile.full_name, mine: [] }; },
    async sendFeedback() { await new Promise((r) => setTimeout(r, 500)); return { sent: true, demo: true }; },
    async setMononLogin(username) {
      await new Promise((r) => setTimeout(r, 500));
      data.profile.supersaas_login = (username || "").trim() || null;
      return { full_name: data.profile.full_name, mine: [] };
    },
    async syncNow() { await new Promise((r) => setTimeout(r, 600)); data.status.last_sync_at = now().toISOString(); return {}; },
    async requestClass(slot_id, join_waitlist) {
      const c = data.classes.find((c) => c.slot_id === slot_id);
      let r = data.requests.find((r) => r.slot_id === slot_id);
      const lim = limitFor(c.name, c.weekday, c.local_time);
      if (lim && new Date(c.opens_at) > now() && !r?.rule_id && r?.status !== "scheduled" && (limitStatus(lim).slots[String(slot_id)] ?? 1) <= 0) {
        const { cap } = limitStatus(lim).room;
        throw new Error(`This is a popular class, and its AutoBook spots for this date are all taken (${cap} of ${cap}). You can still get a reminder when booking opens and book it yourself.`);
      }
      if (!r) data.requests.push((r = { id: uid(), user_id: "demo", slot_id, created_at: now().toISOString() }));
      Object.assign(r, { join_waitlist, status: "scheduled", message: null });
      if (new Date(c.opens_at) <= now()) bookNow(r, c);
      save();
      return { status: r.status, message: r.message };
    },
    async cancelClass(slot_id) {
      const r = data.requests.find((r) => r.slot_id === slot_id);
      const c = data.classes.find((c) => c.slot_id === slot_id);
      if (!r) return { status: "cancelled" };
      if (r.status === "scheduled") Object.assign(r, { status: "skipped", message: "You turned off AutoBook for this class." });
      else {
        const via = r.status === "waitlisted" ? "app_waitlist" : "app";
        if (r.status === "booked") c.booked -= 1;
        if (r.status === "waitlisted") c.waitlist -= 1;
        Object.assign(r, { status: "cancelled", message: "Cancelled from ClassClaim.", cancelled_via: via });
      }
      save();
      return { status: r.status };
    },
    async setRequestStatus(id, status) {
      const r = data.requests.find((r) => r.id === id);
      if (r) r.status = status;
      save();
    },
    async addRule(rule) {
      if (!data.profile.is_admin) {
        const on = data.rules.filter((r) => r.active), most = settingsNow().weekly_limit ?? 4, all = settingsNow().total_limit ?? 15;
        if (on.length >= all) throw new Error(`You can have up to ${all} weekly classes on AutoBook in all. Turn one off or remove it first.`);
        if (demoCounts(rule) && on.filter(demoCounts).length >= most) {
          throw new Error(`This class counts toward your limit of ${most} weekly AutoBook classes, and you've used them all. Turn one off first, or choose a class that rarely fills: those don't count.`);
        }
      }
      const lim = limitFor(rule.class_name, rule.weekday, rule.local_time);
      if (lim && limitStatus(lim).room.free <= 0) {
        const { cap } = limitStatus(lim).room;
        throw new Error(`This popular class's weekly AutoBook spots are all taken (${cap} of ${cap}). Tap "Notify me" to get the next one that opens.`);
      }
      if (data.rules.some((r) => r.class_name === rule.class_name && r.weekday === rule.weekday && r.local_time === rule.local_time)) {
        throw new Error("That class is already on AutoBook every week.");
      }
      const r = { id: uid(), user_id: "demo", active: true, join_waitlist: true, created_at: now().toISOString(), confirmed_at: now().toISOString(), lapsed: false, ...rule };
      data.rules.push(r);
      materialize();
      return clone(r);
    },
    async updateRule(id, patch) {
      const r = data.rules.find((r) => r.id === id);
      if (patch.active && !r.active) Object.assign(r, { confirmed_at: now().toISOString(), lapsed: false });
      Object.assign(r, patch);
      if (!r.active) data.requests = data.requests.filter((q) => !(q.rule_id === id && q.status === "scheduled"));
      materialize();
    },
    async deleteRule(id) {
      data.requests = data.requests.filter((q) => !(q.rule_id === id && q.status === "scheduled"));
      data.rules = data.rules.filter((r) => r.id !== id);
      save();
    },
    async addReminder(slot_id) {
      const c = data.classes.find((c) => c.slot_id === slot_id);
      if (new Date(c.opens_at) <= now()) throw new Error("Booking for this class is already open, so there's nothing to remind you about.");
      const old = data.reminders.find((x) => x.slot_id === slot_id);
      if (old) old.status = "pending";
      else data.reminders.push({ id: uid(), user_id: "demo", slot_id, rule_id: null, status: "pending", created_at: now().toISOString() });
      save();
    },
    async cancelReminder(id) { const x = data.reminders.find((x) => x.id === id); if (x) x.status = "cancelled"; save(); },
    async addReminderRule(rule) {
      if (data.reminderRules.some((r) => r.class_name === rule.class_name && r.weekday === rule.weekday && r.local_time === rule.local_time)) {
        throw new Error("You already get a reminder for that class every week.");
      }
      const r = { id: uid(), user_id: "demo", created_at: now().toISOString(), ...rule };
      data.reminderRules.push(r);
      materialize();
      return clone(r);
    },
    async deleteReminderRule(id) {
      data.reminders = data.reminders.filter((x) => x.rule_id !== id);
      data.reminderRules = data.reminderRules.filter((r) => r.id !== id);
      save();
    },
    async openReminderTest() { throw new Error("Notifications don't work in the demo."); },
    async setNotify(_id, value) { data.profile.notify_email = value; },
    async setDailyEmail(_id, value) { data.profile.daily_email = value; },
    async setMorningEmail(_id, value) { data.profile.morning_email = value; },
    async setShowSupport(value) { data.settings = { ...(data.settings ?? {}), show_support: value }; },
    async setCoachEnabled(value) { data.settings = { ...(data.settings ?? {}), coach_enabled: value }; save(); },
    async setCoachGoals(_id, goals) { await new Promise((r) => setTimeout(r, 400)); data.profile.coach_goals = goals; save(); },
    async addCoachSkip(skip) { await new Promise((r) => setTimeout(r, 600)); (data.coachSkips ??= []).push({ id: uid(), created_at: now().toISOString(), ...skip }); save(); },
    async removeCoachSkip(id) { await new Promise((r) => setTimeout(r, 400)); data.coachSkips = (data.coachSkips ?? []).filter((k) => k.id !== id); save(); },
    async setBookingPaused(value) { data.settings = { ...(data.settings ?? {}), booking_paused: value }; },
    async setRequireApproval(value) { data.settings = { ...(data.settings ?? {}), require_approval: value }; },
    async removeMember() { throw new Error("Members can't be removed in the demo."); },
    // Pretend history: the demo's classes repeated over past weeks with made-up (steady) numbers.
    async adminInsights() {
      await ensure();
      const t = now().getTime();
      const seen = new Map();
      for (const c of data.classes) if (!c.removed_at) seen.set(`${c.name}|${c.weekday}|${c.local_time}`, c);
      const out = [];
      let seed = 7;
      const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
      for (const c of seen.values()) {
        const pop = rnd();
        for (let wk = 1; wk <= 12; wk++) {
          const W = 7 * 86400e3, base = new Date(c.starts_at).getTime();
          const d = new Date(base - (Math.max(0, Math.ceil((base - t) / W)) + wk - 1) * W);
          if (d.getTime() >= t) continue;
          const cap = c.capacity || 20;
          const want = Math.round(cap * (0.25 + pop * 1.1) * (0.85 + rnd() * 0.3));
          const b = Math.min(cap, want), wl = Math.max(0, want - cap);
          const o = new Date(d.getTime() - (new Date(c.starts_at) - new Date(c.opens_at)));
          out.push({ s: c.slot_id * 100 + wk, n: c.name, i: c.instructor, r: c.room, f: c.format, w: c.weekday, t: c.local_time,
            d: d.toISOString(), o: o.toISOString(), cap, b, wl, x: rnd() < 0.01,
            ff: wk <= 3 && b >= cap ? Math.round(pop > 0.8 ? rnd() * 60 : 60 + rnd() * 2500) : null, cc: Math.round(b * 0.08 * rnd()) });
        }
      }
      out.sort((a, b) => a.d.localeCompare(b.d));
      return { tracking_since: new Date(t - 21 * 86400e3).toISOString(), classes: out };
    },
    async adminLimits() {
      await ensure();
      const sug = data.classes.find((c) => !c.removed_at && c.capacity >= 20 && !limitFor(c.name, c.weekday, c.local_time) && c.booked >= c.capacity);
      return { share: settingsNow().popular_share ?? 50, weekly_limit: settingsNow().weekly_limit ?? 4,
        total_limit: settingsNow().total_limit ?? 15, quotas: quotaList(),
        limited: data.limited.map((l) => { const x = limitStatus(l); return { n: l.n, w: l.w, t: l.t, room: x.room, line: x.line }; }),
        suggested: sug ? [{ n: sug.name, w: sug.weekday, t: sug.local_time, cap: sug.capacity, measured: 2, fast: 1, med: 50 }] : [] };
    },
    async classHappened(slot_id) {
      const c = data.classes.find((x) => x.slot_id === slot_id);
      if (!c || !c.removed_at || new Date(c.starts_at) > new Date()) throw new Error("Only a class that has started and was removed can be marked as held.");
      c.removed_at = null;
      save();
    },
    async setClassLimit(n, w, t, on) {
      data.limited = data.limited.filter((l) => keyOf(l.n, l.w, l.t) !== keyOf(n, w, t));
      if (on) data.limited.push({ n, w, t, othersFull: false });
      else data.limitWaits = data.limitWaits.filter((x) => keyOf(x.class_name, x.weekday, x.local_time) !== keyOf(n, w, t));
      save();
    },
    async setPopularShare(value) { data.settings = { ...settingsNow(), popular_share: value }; },
    async setTotalLimit(value) { data.settings = { ...settingsNow(), total_limit: value }; },
    async setClassQuota(n, w, t, mode) { data.quotaChoice = { ...data.quotaChoice, [keyOf(n, w, t)]: mode === "auto" ? null : mode }; },
    async setWeeklyLimit(value) { data.settings = { ...settingsNow(), weekly_limit: value }; },
    async joinLimitLine(x) {
      if (data.limitWaits.some((w) => keyOf(w.class_name, w.weekday, w.local_time) === keyOf(x.class_name, x.weekday, x.local_time))) return;
      data.limitWaits.push({ ...x, created_at: now().toISOString() });
      save();
    },
    async leaveLimitLine(x) {
      data.limitWaits = data.limitWaits.filter((w) => keyOf(w.class_name, w.weekday, w.local_time) !== keyOf(x.class_name, x.weekday, x.local_time));
      save();
    },
    async coachAdmin() {
      const at = now().toISOString();
      return { month: { runs: 214, cost: 0.31 }, members: [
        { name: "Dana Example", generated_at: at, line: "Five weeks in a row now, and this week is already on track.", more: "Two more classes gets you the Strength Week badge.", heads_up: null, suggestion: null },
        { name: "Sam Sample", generated_at: at, line: "Three Tuesday cycle classes in a row is becoming a habit.", more: null, heads_up: "Thursday's Sweat and Stretch was removed from the schedule.", suggestion: null },
        { name: "Pat Placeholder", generated_at: at, line: "Your mornings have been steady this month.", more: null, heads_up: null, suggestion: "Barre Flow on Monday at 7:30 AM fits right after your usual class." },
      ] };
    },
    async adminStats() {
      return { members: 14, members_30: 5, weekly: 31, weekly_people: 11, booked_30: 112, booked_all: 260,
        released_30: 17, released_all: 33, released_link_30: 12, skipped_30: 9, skipped_all: 21, paused_30: 4, paused_all: 4 };
    },
    async confirmRules(ids = null) {
      const hit = data.rules.filter((r) => r.active && (!ids || ids.includes(r.id)));
      hit.forEach((r) => Object.assign(r, { confirmed_at: now().toISOString(), lapsed: false }));
      materialize();
      return hit.length;
    },
    async setTrusted() { throw new Error("Members can't be changed in the demo."); },
    async setConfirmEmail(_id, value) { data.profile.confirm_email = value; },
    async emailPeek() { throw new Error("Email links don't work in the demo."); },
    async pushTest() { throw new Error("Notifications don't work in the demo."); },
    async streakTest() { throw new Error("Notifications don't work in the demo."); },
    async listAccessRequests() { return clone(data.access); },
    async decideRequest(id, approve) {
      const r = data.access.find((r) => r.id === id);
      Object.assign(r, { status: approve ? "approved" : "rejected", decided_at: now().toISOString(), decided_by: "demo" });
      return { status: r.status };
    },
    async listMembers() {
      const ago = (d) => new Date(Date.now() - d * 86400e3).toISOString();
      return [clone(data.profile),
        { id: "demo-riley", email: "riley@example.com", full_name: "Riley Park", is_admin: false, trusted: false, linked_at: ago(1), created_at: ago(20) },
        { id: "demo-morgan", email: "morgan@example.com", full_name: "Morgan Lee", is_admin: false, trusted: true, linked_at: ago(3), created_at: ago(60) }];
    },
  };
}
