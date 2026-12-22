// Badges and the weekly streak, worked out from a member's class history.
// A class counts once it has started and the member was still booked into it.
// Weeks run Sunday to Saturday, like the schedule.
//
// Two things the member can't help never break a streak:
// - A class they were booked into that the Monon Center removed from the schedule within 24 hours
//   of its start (st 'removed') counts toward that week's streak, but toward no other badge.
// - Holidays: with classDays (every date that had classes), a week the Monon Center was closed on
//   one of its usual class days needs one class fewer (never fewer than 1), and a week with no
//   classes at all is skipped: it neither adds to the streak nor breaks it.
//
// history rows (from my_class_history): { s: starts_at, d: 'YYYY-MM-DD', t: 'HH:MM', w: weekday 0=Sun,
//   n: name, i: instructor, f: format, st: 'booked'|'cancelled'|'removed', cv: cancelled_via, ca: completed_at, r: weekly }

export const STREAK_GOAL = 2; // classes in a week to keep the streak going

// Seniors classes are meant for older adults, so no badge may need one. They still count as a class
// type for anyone who takes them.
const SENIORS = 14;

const addDays = (ymd, n) => {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekOf = (ymd) => addDays(ymd, -new Date(ymd + "T12:00:00Z").getUTCDay());

// The share of a list (in date order) needed before fn(list) reaches target, or null if never.
// Every rule below only grows as classes are added, so a binary search finds the day it was earned.
function earnedOn(items, fn, target) {
  if (fn(items) < target) return null;
  let lo = 1, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (fn(items.slice(0, mid)) >= target) hi = mid; else lo = mid + 1;
  }
  return items[lo - 1].d;
}

const groupBy = (items, key) => {
  const m = new Map();
  for (const x of items) {
    const k = key(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
};

// Most classes of one kind in any single week.
const bestWeek = (pred) => (items) => {
  let best = 0;
  for (const list of groupBy(items.filter(pred), (x) => weekOf(x.d)).values()) best = Math.max(best, list.length);
  return best;
};
const mostTypesInAWeek = (items) => {
  let best = 0;
  for (const list of groupBy(items.filter((x) => x.f != null), (x) => weekOf(x.d)).values()) {
    best = Math.max(best, new Set(list.map((x) => x.f)).size);
  }
  return best;
};
const distinct = (key) => (items) => new Set(items.map(key).filter(Boolean)).size;

// Longest run of consecutive weeks with at least `goal` classes.
function weekRuns(items, goal) {
  const weeks = [...groupBy(items, (x) => weekOf(x.d))].filter(([, l]) => l.length >= goal).map(([w]) => w).sort();
  let best = 0, run = 0, prev = null;
  for (const w of weeks) {
    run = prev && addDays(prev, 7) === w ? run + 1 : 1;
    best = Math.max(best, run);
    prev = w;
  }
  return best;
}

// The streak goal for each week, from the days the Monon Center had classes (see the top of this file).
// Returns weekGoal(weekStart): STREAK_GOAL normally, less in a holiday week, 0 for a week with no classes.
function streakGoals(classDays) {
  const days = new Set((classDays || []).map(String));
  if (days.size < 14) return () => STREAK_GOAL; // not enough schedule to tell a holiday from a gap
  const sorted = [...days].sort();
  const first = sorted[0], last = sorted[sorted.length - 1];
  // Usual class days: weekdays with classes in at least half the weeks.
  const perDay = Array(7).fill(0);
  for (const d of days) perDay[new Date(d + "T12:00:00Z").getUTCDay()]++;
  const top = Math.max(...perDay);
  const usual = perDay.map((n) => n >= top / 2);
  const cache = new Map();
  return (week) => {
    if (cache.has(week)) return cache.get(week);
    let closed = 0, known = 0;
    for (let i = 0; i < 7; i++) {
      const d = addDays(week, i);
      if (d < first || d > last || !usual[i]) continue; // outside what we know, or not a usual class day
      known++;
      if (!days.has(d)) closed++;
    }
    const goal = known && closed === known ? 0 : Math.max(1, STREAK_GOAL - closed);
    cache.set(week, goal);
    return goal;
  };
}

// Longest run of weeks that reached their goal; weeks with no classes at all are passed over.
function streakRun(items, weekGoal) {
  if (!items.length) return 0;
  const count = new Map();
  for (const x of items) count.set(weekOf(x.d), (count.get(weekOf(x.d)) ?? 0) + 1);
  const weeks = [...count.keys()].sort();
  let best = 0, run = 0;
  for (let w = weeks[0]; w <= weeks[weeks.length - 1]; w = addDays(w, 7)) {
    const goal = weekGoal(w), n = count.get(w) ?? 0;
    if (goal === 0) { if (n > 0) run++; } else if (n >= goal) run++; else run = 0;
    best = Math.max(best, run);
  }
  return best;
}

// Same class, same day and time, several weeks running.
const longestRegular = (items) => {
  let best = 0;
  for (const list of groupBy(items, (x) => `${x.n.toLowerCase()}|${x.w}|${x.t}`).values()) {
    best = Math.max(best, weekRuns(list, 1));
  }
  return best;
};
const weekendPairs = (items) => {
  const days = new Set(items.map((x) => x.d));
  let n = 0;
  for (const d of days) if (new Date(d + "T12:00:00Z").getUTCDay() === 6 && days.has(addDays(d, 1))) n++;
  return n;
};

export function computeBadges(history, { now = new Date(), formats = {}, classDays = null } = {}) {
  const all = [...(history || [])].sort((a, b) => String(a.s).localeCompare(String(b.s)));
  const started = (x) => new Date(x.s).getTime() <= now.getTime();
  const done = all.filter((x) => x.st === "booked" && started(x));
  const ahead = all.filter((x) => x.st === "booked" && !started(x));
  // The streak also counts classes removed from the schedule at the last minute.
  const streakDone = all.filter((x) => (x.st === "booked" || x.st === "removed") && started(x));
  const weekGoal = streakGoals(classDays);
  const longestStreak = (items) => streakRun(items, weekGoal);
  const gaveBack = all.filter((x) => x.st === "cancelled" && x.cv && x.ca &&
    new Date(x.s).getTime() - new Date(x.ca).getTime() >= 12 * 3600e3);

  const todayYmd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Indiana/Indianapolis" }).format(now);
  const thisWeek = weekOf(todayYmd);
  const inThisWeek = (x) => weekOf(x.d) === thisWeek;
  const weekDone = done.filter(inThisWeek);
  const weekAhead = ahead.filter(inThisWeek);

  // Streak: the current week only adds once it reaches the goal; until then it doesn't break anything.
  // A week with no classes at all (a holiday closure) is passed over.
  const byWeek = groupBy(streakDone, (x) => weekOf(x.d));
  const n = (w) => byWeek.get(w)?.length ?? 0;
  const hit = (w) => weekGoal(w) === 0 ? n(w) > 0 : n(w) >= weekGoal(w);
  const earliest = streakDone.length ? weekOf(streakDone[0].d) : thisWeek;
  let current = 0;
  for (let w = hit(thisWeek) ? thisWeek : addDays(thisWeek, -7); w >= earliest; w = addDays(w, -7)) {
    if (hit(w)) current++;
    else if (weekGoal(w) !== 0) break;
  }
  const goal = weekGoal(thisWeek) || STREAK_GOAL;
  const streak = {
    current,
    best: longestStreak(streakDone),
    goal,                       // this week's goal (lower in a holiday week)
    usualGoal: STREAK_GOAL,
    holiday: goal < STREAK_GOAL,
    thisWeek: streakDone.filter(inThisWeek).length,
    plannedThisWeek: weekAhead.length,
    safe: n(thisWeek) >= goal,
  };

  const typeIds = Object.keys(formats).map(Number);
  const mainTypes = typeIds.filter((f) => f !== SENIORS);
  const label = (f) => formats[f]?.label ?? "";

  // Each badge: a measure over classes, the targets for each level, and how to describe progress.
  const defs = [
    { id: "milestones", emoji: "🏅", name: "Milestones", levels: [10, 25, 50, 100], fn: (l) => l.length,
      desc: (n) => `Take ${n} classes`, unit: "classes" },
    { id: "streak", emoji: "🔥", name: "On a Roll", levels: [4, 8, 12], source: "streak", fn: longestStreak,
      desc: (n) => `${n === 8 || n === 11 || n === 18 ? "An" : "A"} ${n}-week streak (${STREAK_GOAL}+ classes every week)`, unit: "weeks in a row", useBest: true },
    { id: "cardio", emoji: "❤️‍🔥", name: "Cardio Week", levels: [3], fn: bestWeek((x) => x.f === 1),
      desc: () => "3 cardio classes in one week", week: (l) => l.filter((x) => x.f === 1).length },
    { id: "strength", emoji: "💪", name: "Strength Week", levels: [3], fn: bestWeek((x) => x.f === 4),
      desc: () => "3 strength classes in one week", week: (l) => l.filter((x) => x.f === 4).length },
    { id: "zen", emoji: "🧘", name: "Zen Week", levels: [3], fn: bestWeek((x) => x.f === 2),
      desc: () => "3 mind/body classes in one week", week: (l) => l.filter((x) => x.f === 2).length },
    { id: "rounded", emoji: "🎯", name: "Well Rounded", levels: [3], fn: mostTypesInAWeek,
      desc: () => "3 different class types in one week, like Cardio, Strength and Mind/Body", week: (l) => new Set(l.map((x) => x.f).filter((f) => f != null)).size },
    { id: "spectrum", emoji: "🌈", name: "Full Spectrum", levels: [mainTypes.length || 4],
      fn: (l) => new Set(l.map((x) => x.f).filter((f) => typeIds.includes(f))).size,
      desc: (n) => `Try ${n} class types${mainTypes.length ? ` (${mainTypes.map(label).join(", ")})` : ""}`, unit: "types",
      missing: (l) => { const have = new Set(l.map((x) => x.f)); return mainTypes.filter((f) => !have.has(f)).map(label); } },
    { id: "faces", emoji: "👋", name: "New Faces", levels: [3, 5, 10], fn: distinct((x) => x.i?.trim()),
      desc: (n) => `Classes with ${n} different instructors`, unit: "instructors" },
    { id: "explorer", emoji: "🧭", name: "Something New", levels: [5, 10, 20], fn: distinct((x) => x.n.trim().toLowerCase()),
      desc: (n) => `Try ${n} different classes`, unit: "classes" },
    { id: "regular", emoji: "📅", name: "Regular", levels: [4], fn: longestRegular,
      desc: () => "The same weekly class 4 weeks in a row", unit: "weeks in a row" },
    { id: "early", emoji: "🌅", name: "Early Bird", levels: [5], fn: (l) => l.filter((x) => x.t < "07:00").length,
      desc: () => "5 classes that start before 7 AM", unit: "early classes" },
    { id: "owl", emoji: "🦉", name: "Night Owl", levels: [5], fn: (l) => l.filter((x) => x.t >= "18:00").length,
      desc: () => "5 classes that start at 6 PM or later", unit: "evening classes" },
    { id: "weekend", emoji: "🏖️", name: "Weekend Warrior", levels: [1], fn: weekendPairs,
      desc: () => "A Saturday and a Sunday class in the same weekend" },
    { id: "sport", emoji: "🤝", name: "Good Sport", levels: [3], source: "gaveBack", fn: (l) => l.length,
      desc: () => "Give back a spot at least 12 hours ahead, 3 times", unit: "spots given back" },
  ];

  const badges = defs.map((b) => {
    const items = b.source === "gaveBack" ? gaveBack : b.source === "streak" ? streakDone : done;
    const value = b.fn(items);
    const level = b.levels.filter((n) => value >= n).length;
    const next = b.levels[level] ?? null;
    const target = next ?? b.levels[b.levels.length - 1];
    let progress;
    if (b.week && next != null) {
      // Week badges show this week's count, including classes already booked later this week.
      const have = b.week(weekDone), planned = b.week(weekDone.concat(weekAhead)) - have;
      progress = { have, need: next, text: `${have} of ${next} this week${planned > 0 ? ` (+${planned} booked)` : ""}` };
    } else if (next != null) {
      progress = { have: value, need: next, text: `${value} of ${next}${b.unit ? ` ${b.unit}` : ""}` };
    }
    if (b.missing && next != null) {
      const miss = b.missing(items);
      const left = next - value; // fewer than what's missing when a Seniors class filled one of the spots
      if (miss.length) progress.text += left < miss.length ? ` · ${left} more from: ${miss.join(", ")}` : ` · still to try: ${miss.join(", ")}`;
    }
    return {
      id: b.id, emoji: b.emoji, name: b.name,
      desc: b.desc(target),
      descs: b.levels.map((n) => b.desc(n)), // what each level asks for (used in "new badge" notices)
      level, levels: b.levels.length,
      earned: level > 0,
      earnedOn: level > 0 ? earnedOn(items, b.fn, b.levels[level - 1]) : null,
      progress,
    };
  });

  return { streak, badges, total: done.length, earnedCount: badges.filter((b) => b.earned).length };
}
