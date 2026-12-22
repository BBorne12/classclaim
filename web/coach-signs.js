// What the coach's sign says when he pops up over his tile on My classes.
// The special ones only come up when they're true for this member; praise is only for people who
// have booked or taken a class. Never the same one twice in a row, except on a holiday, when the
// holiday's sign always shows.

import { holidaySigns } from "./holidays.js?v=20261222j";

const TZ = "America/Indiana/Indianapolis";
const ymd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const dayAfter = (day) => { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };

export const ANYONE = ["You got this!", "Let's go!"];
export const PRAISE = ["Great job!", "Keep it up!", "Way to go!", "Nice work!", "Go you!", "Looking strong!", "You rock!"];
const TIMELY_ODDS = 0.65; // how often a special one is shown when one fits
const NEW_DAYS = 7;

// The sayings that fit this member right now: { usual, timely, holiday }.
export function signChoices(data, now = new Date()) {
  const today = ymd(now), tomorrow = dayAfter(today);
  const history = data.history ?? [], requests = (data.requests ?? []).filter((r) => r.cls);
  const isAhead = (s) => new Date(s) > now;
  // Days with a class they hold a spot in (not just a waitlist), booked here or on the Monon schedule.
  const booked = new Set([
    ...history.filter((x) => x.st === "booked" && isAhead(x.s)).map((x) => x.s),
    ...requests.filter((r) => r.status === "booked" && !r.cls.removed_at && isAhead(r.cls.starts_at)).map((r) => r.cls.starts_at),
  ].map((s) => ymd(new Date(s))));
  const planned = booked.size > 0 || (data.rules ?? []).some((r) => r.active) ||
    requests.some((r) => ["scheduled", "in_progress", "waitlisted"].includes(r.status) && isAhead(r.cls.starts_at));
  const active = booked.size > 0 || history.some((x) => x.st === "booked") || requests.some((r) => r.status === "booked");

  const usual = [...ANYONE, ...(active ? PRAISE : [])];
  if ((data.badges?.streak?.current ?? 0) >= 2) usual.push("Nice streak!", "Nice streak!"); // true for weeks on end, so mixed in rather than taking over

  const timely = [];
  if ((data.newBadges ?? []).length) timely.push("New badge!");
  if (booked.has(today)) timely.push("Class today!");
  if (booked.has(tomorrow)) timely.push("See you tomorrow!");
  if (!planned) timely.push("Pick a class!");
  const joined = data.profile?.created_at;
  if (joined && now - new Date(joined) < NEW_DAYS * 86400e3) timely.push("Welcome!");
  if (new Date(today + "T12:00:00Z").getUTCDay() === 1) timely.push("Happy Monday!");
  if (["12-31", "01-02", "01-03"].includes(today.slice(5))) timely.push("Happy New Year!");
  if (today.slice(5) >= "12-18" && today.slice(5) <= "12-23") timely.push("Happy Holidays!");
  return { usual, timely, holiday: holidaySigns(today) };
}

export function pickSign(data, { now = new Date(), last = null, random = Math.random } = {}) {
  const { usual, timely, holiday } = signChoices(data, now);
  if (holiday.length) return holiday[Math.floor(random() * holiday.length)];
  const fresh = (list) => list.filter((x) => x !== last);
  const special = fresh(timely);
  const from = special.length && random() < TIMELY_ODDS ? special : fresh(usual);
  return from[Math.floor(random() * from.length)];
}
