// Holidays for the coach's sign. Every date is worked out from its rule, so nothing needs updating
// from year to year. The clock changes come from the time zone itself, on whichever day they fall.

const TZ = "America/Indiana/Indianapolis";
const pad = (n) => String(n).padStart(2, "0");
const weekday = (y, m, d) => new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay(); // 0 = Sunday
const nth = (y, m, wd, n) => 1 + ((wd - weekday(y, m, 1) + 7) % 7) + 7 * (n - 1);
const md = (m, d) => `${pad(m)}-${pad(d)}`;

function easter(y) { // the usual Gregorian calendar method
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = b >> 2, e = b % 4, g = Math.floor((8 * b + 13) / 25);
  const h = (19 * a + b - d - g + 15) % 30, i = c >> 2, k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451), n = h + l - 7 * m + 114;
  return md(Math.floor(n / 31), (n % 31) + 1);
}

// First days of the seasons (Meeus's formulas for 2000 to 3000, good to within minutes), as a local date.
const SEASONS = {
  spring: [2451623.80984, 365242.37404, 0.05169, -0.00411, -0.00057],
  summer: [2451716.56767, 365241.62603, 0.00325, 0.00888, -0.0003],
  fall: [2451810.21715, 365242.01767, -0.11575, 0.00337, 0.00078],
  winter: [2451900.05952, 365242.74049, -0.06223, -0.00823, 0.00032],
};
const localDay = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
function season(y, which) {
  const u = (y - 2000) / 1000, jd = SEASONS[which].reduce((sum, c, i) => sum + c * u ** i, 0);
  return localDay.format(new Date((jd - 2440587.5) * 86400e3)).slice(5);
}

// Hours the clocks moved overnight into this day: 1 in spring, -1 in fall, 0 otherwise.
const hourAt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23" });
function clockChange(ymd) {
  const noon = Date.parse(ymd + "T17:00:00Z");
  return Number(hourAt.format(noon)) - Number(hourAt.format(noon - 86400e3));
}

// The signs for a day ("YYYY-MM-DD"), usually none.
export function holidaySigns(ymd) {
  const y = Number(ymd.slice(0, 4)), day = ymd.slice(5);
  const memorial = 31 - ((weekday(y, 5, 31) + 6) % 7); // last Monday in May; the Indy 500 is the day before
  const shift = clockChange(ymd);
  return [
    ["Happy New Year!", day === "01-01"],
    ["I see my shadow!", day === "02-02"],
    ["Happy Valentine's Day!", day === "02-14"],
    ["Spring forward!", shift > 0],
    ["Feeling lucky!", day === "03-17"],
    ["Hello, spring!", day === season(y, "spring")],
    ["Happy Easter!", day === easter(y)],
    ["May the 4th!", day === "05-04"],
    ["Yay, moms!", day === md(5, nth(y, 5, 0, 2))],
    ["Start your engine!", day === md(5, memorial - 1)],
    ["Happy Juneteenth!", day === "06-19"],
    ["Yay, dads!", day === md(6, nth(y, 6, 0, 3))],
    ["Hello, summer!", day === season(y, "summer")],
    ["Happy Yoga Day!", day === "06-21"],
    ["Happy 4th!", day === "07-04"],
    ["Happy Labor Day!", day === md(9, nth(y, 9, 1, 1))],
    ["Hello, fall!", day === season(y, "fall")],
    ["Boo!", day === "10-31"],
    ["Extra hour!", shift < 0],
    ["Thankful for you!", day === md(11, nth(y, 11, 4, 4))],
    ["Hello, winter!", day === season(y, "winter")],
    ["Merry Christmas!", day === "12-24" || day === "12-25"],
  ].filter(([, on]) => on).map(([sign]) => sign);
}
