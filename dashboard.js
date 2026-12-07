"use strict";

/*
 * Luach Dashboard - browser-only version
 * Ported from the original Perl dashboard logic.
 * No Linux, Perl, Python, or local web server is required at runtime.
 */

const DEFAULT_LOCATION = {
  name: "Toronto, Ontario, Canada",
  latitude: 43.6532,
  longitude: -79.3832,
  timezone: "America/Toronto",
  countryCode: "CA",
};

const LOCATION_STORAGE_KEY = "luach-dashboard-location-v1";
const TIME_FORMAT_STORAGE_KEY = "luach-dashboard-time-format-v1";

function loadSavedLocation() {
  try {
    const saved = JSON.parse(localStorage.getItem(LOCATION_STORAGE_KEY) || "null");
    if (saved && Number.isFinite(Number(saved.latitude)) && Number.isFinite(Number(saved.longitude)) && saved.timezone) {
      return {
        name: String(saved.name || "Selected location"),
        latitude: Number(saved.latitude),
        longitude: Number(saved.longitude),
        timezone: String(saved.timezone),
        countryCode: String(saved.countryCode || "").toUpperCase(),
      };
    }
  } catch (error) {
    console.warn("Unable to read saved location", error);
  }
  return { ...DEFAULT_LOCATION };
}

const SAVED_LOCATION = loadSavedLocation();
const CONFIG = {
  ...SAVED_LOCATION,
  refreshCushionMs: 3000,
  retryAfterErrorMs: 60000,
};

const HEB = "https://www.hebcal.com";
let refreshTimer = null;
let hebrewDateBoundaryTimer = null;
let gregorianMidnightTimer = null;
let lastData = null;
let timeFormat = localStorage.getItem(TIME_FORMAT_STORAGE_KEY) === "24" ? "24" : "12";
let nextRefreshTarget = null;

const $ = (id) => document.getElementById(id);

function datePartsInZone(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: CONFIG.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const out = {};
  for (const p of parts) if (p.type !== "literal") out[p.type] = p.value;
  return {
    year: Number(out.year), month: Number(out.month), day: Number(out.day),
    hour: Number(out.hour), minute: Number(out.minute), second: Number(out.second),
  };
}

function ymd(parts) {
  return `${parts.year}-${String(parts.month).padStart(2,"0")}-${String(parts.day).padStart(2,"0")}`;
}

function addDays(iso, days) {
  const [y,m,d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth()+1).padStart(2,"0")}-${String(dt.getUTCDate()).padStart(2,"0")}`;
}

function perlWday(iso) {
  const [y,m,d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y,m-1,d,12)).getUTCDay() + 1; // Sunday=1 ... Saturday=7
}

function daysBetween(a, b) {
  const [ay,am,ad] = a.split("-").map(Number);
  const [by,bm,bd] = b.split("-").map(Number);
  return Math.floor((Date.UTC(by,bm-1,bd) - Date.UTC(ay,am-1,ad))/86400000);
}

function humanDate(iso, opts = {}) {
  const [y,m,d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y,m-1,d,12));
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: opts.short ? "short" : "long",
    day: "numeric",
    year: opts.year === false ? undefined : "numeric",
    weekday: opts.weekday === "short" ? "short" : (opts.weekday ? "long" : undefined),
  }).format(dt);
}

function currentGregorianIso() {
  return ymd(datePartsInZone(new Date()));
}

function renderGregorianDateNow() {
  const el = $("gregorian-date");
  if (el) el.textContent = humanDate(currentGregorianIso(), {weekday:true});
}

function findNextMidnightInConfiguredZone() {
  const now = Date.now();
  const today = ymd(datePartsInZone(new Date(now)));

  // Find a point after the next local date boundary, then binary-search back
  // to approximately the first second of the new civil day. This is based
  // entirely on CONFIG.timezone, not the computer's own timezone.
  let lo = now;
  let hi = now + 27 * 3600000;
  while (ymd(datePartsInZone(new Date(hi))) === today) hi += 6 * 3600000;

  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (ymd(datePartsInZone(new Date(mid))) === today) lo = mid;
    else hi = mid;
  }
  return new Date(hi);
}

function scheduleGregorianMidnightBoundary() {
  if (gregorianMidnightTimer) clearTimeout(gregorianMidnightTimer);
  gregorianMidnightTimer = null;

  renderGregorianDateNow();
  const target = findNextMidnightInConfiguredZone();
  const delay = Math.max(1000, target.getTime() - Date.now() + 1000);

  gregorianMidnightTimer = setTimeout(() => {
    // Advance the visible Gregorian date immediately at midnight in the
    // selected location, then refresh all date-dependent dashboard data.
    renderGregorianDateNow();
    refreshDashboard();
  }, delay);
}

function dayName(iso) {
  const [y,m,d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", {weekday:"long", timeZone:"UTC"})
    .format(new Date(Date.UTC(y,m-1,d,12)));
}


function parseHebrewDate(value) {
  const text = String(value || "");
  const m = text.match(/(\d+)\s+(Nisan|Iyyar|Sivan|Tamuz|Tammuz|Av|Elul|Tishrei|Cheshvan|Kislev|Tevet|Shvat|Shevat|Adar(?:\s+I{1,2})?)/i);
  return m ? { day: Number(m[1]), month: m[2] } : { day: 0, month: "" };
}


function hoshanotForSukkotDay(hDay, wday) {
  // Ashkenaz Hoshanot sequence.  The order varies with the weekday on
  // which 15 Tishrei falls.  Shabbat and Hoshana Rabbah use the
  // dashboard's requested descriptive labels.
  if (hDay < 15 || hDay > 21) return "";
  if (hDay === 21) return "Hoshanot for Hoshana Raba";
  if (wday === 7) return "Hoshanot for Shabbat";

  const offset = hDay - 15;
  const firstDayWday = ((wday - 1 - offset) % 7 + 7) % 7 + 1;
  const sequences = {
    2: [1, 2, 3, 6, 4, 7],       // Sukkot begins Monday
    3: [1, 2, 3, 4, 7, 5],       // Tuesday
    5: [1, 2, 7, 3, 4, 5],       // Thursday
    7: [7, 1, 3, 2, 4, 5],       // Shabbat
  };
  const names = {
    1: "Lemaan Amitach",
    2: "Even Shetiyah",
    3: "E'eroch Shu'i",
    4: "Eil L'Moshaot",
    5: "Adon HaMoshiah",
    6: "Om Ani Chomah",
    7: "Hoshanot for Shabbat",
  };
  const seq = sequences[firstDayWday];
  if (!seq || offset < 0 || offset >= seq.length) return "";
  const value = names[seq[offset]] || "";
  return value.startsWith("Hoshanot") ? value : `Hoshanot: ${value}`;
}

function hebrewDateForGregorianDay(items, day) {
  for (const item of items || []) {
    if (String(item.date || "").slice(0, 10) !== day) continue;
    if (item.hdate) return String(item.hdate);
    if (/^hebdate$/i.test(String(item.category || "")) && item.title_orig) return String(item.title_orig);
    if (/^hebdate$/i.test(String(item.category || "")) && item.title) return String(item.title);
  }
  return "";
}

function isCholHaMoedTitle(title) {
  return /Chol HaMoed/i.test(String(title || "")) || /\(CH[’‘'"]{0,2}M\)/i.test(String(title || ""));
}

function usesShortenedKabbalatShabbat(title, category = "") {
  // Only true Yom Tov / Chol HaMoed events should shorten Kabbalat Shabbat.
  // Avoid substring false-positives such as "Rosh Hashana LaBehemot".
  const t = String(title || "").trim();
  const c = String(category || "").toLowerCase();
  if (c !== "holiday") return false;
  if (/Rosh Hashana LaBehemot/i.test(t)) return false;
  return isCholHaMoedTitle(t) || /^Pesach(?:\s|$)|^Shavuot(?:\s|$)|^Sukkot(?:\s|$)|^Shemini Atzeret(?:\s|$)|^Simchat Torah(?:\s|$)|^Rosh Hashana(?:\s|$)|^Yom Kippur(?:\s|$)/i.test(t);
}

function formatTime(dateOrIso, { seconds = false } = {}) {
  const dt = dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso);
  if (Number.isNaN(dt.getTime())) return seconds ? "--:--:--" : "--:--";
  const opts = {
    timeZone: CONFIG.timezone,
    hour: timeFormat === "12" ? "numeric" : "2-digit",
    minute: "2-digit",
    hour12: timeFormat === "12",
  };
  if (seconds) opts.second = "2-digit";
  if (timeFormat === "24") opts.hourCycle = "h23";
  let text = new Intl.DateTimeFormat("en-US", opts).format(dt);
  if (timeFormat === "12") text = text.replace(/\s*([AP]M)$/i, (_, ap) => ` ${ap.toLowerCase()}`);
  return text;
}

function hhmmFromIso(value) {
  return formatTime(value);
}

function renderTimeFormatDependentFields() {
  if ($("time-format")) $("time-format").value = timeFormat;
  updateClock();
  if (lastData) {
    renderZmanim(lastData.zmanim);
    renderCandles(lastData.candle_lighting);
    if (lastData.updated?.epoch) {
      $("update-status").textContent = `Data updated ${formatTime(new Date(lastData.updated.epoch))}`;
    }
  }
  if (nextRefreshTarget) {
    $("next-refresh").textContent = `Next Hebcal API refresh: ${formatTime(nextRefreshTarget)}`;
  }
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
  return response.json();
}

function buildUrls(today, lookahead) {
  const loc = `latitude=${encodeURIComponent(CONFIG.latitude)}&longitude=${encodeURIComponent(CONFIG.longitude)}&tzid=${encodeURIComponent(CONFIG.timezone)}`;
  const israel = CONFIG.countryCode === "IL" ? "on" : "off";
  return {
    zmanim: `${HEB}/zmanim?cfg=json&${loc}&date=${today}`,
    zmanimTomorrow: `${HEB}/zmanim?cfg=json&${loc}&date=${addDays(today, 1)}`,
    calendar: `${HEB}/hebcal?v=1&cfg=json&maj=on&min=on&mod=on&nx=on&ss=on&s=on&mf=on&c=on&F=on&dpa=on&d=on&b=on&molad=on&mvch=on&i=${israel}&${loc}&start=${today}&end=${lookahead}`,
  };
}

async function calculateDashboard() {
  const now = new Date();
  const p = datePartsInZone(now);
  const today = ymd(p);
  const tomorrow = addDays(today, 1);
  const lookahead = addDays(today, 60);
  const wday = perlWday(today);

  const urls = buildUrls(today, lookahead);
  const [zmanimData, zmanimTomorrowData, calData] = await Promise.all([
    fetchJson(urls.zmanim), fetchJson(urls.zmanimTomorrow), fetchJson(urls.calendar),
  ]);

  let hebrewDate = "";
  let dafYomi = "Loading Daf Yomi...";
  const holidaysToday = [];
  let isHoliday = false;

  let tachanunToday = true;
  let tachanunMincha = true;
  let tachanunReason = "Standard Weekday";

  const shachElements = [];
  const minchaElements = [];
  const maarivElements = [];
  let musafDisplay = "";

  const isIsraelLocation = CONFIG.countryCode === "IL";
  let seasonalPhrase = isIsraelLocation ? "Morid HaTal" : "";
  let isMevarchim = false;
  let mevarchimTitle = "";
  let moladInfo = "";
  let isBeforeShavuot = false;
  let isBeforeTishaBav = false;

  // Use exactly one parshah cycle: Israel for Israeli locations, Diaspora elsewhere.
  // Find the next Shabbat on which a regular weekly parshah is actually read.
  // The calendar feed omits a parashat event on festival Shabbatot, so searching
  // forward automatically skips those weeks.
  let parshahDisplay = "No upcoming Parshah found";

  let hasYaalehShach = false, hasYaalehMincha = false, hasYaalehMaariv = false;
  let hasAlHanissimShach = false, hasAlHanissimMincha = false, hasAlHanissimMaariv = false;
  const hallelShach = [], torahShach = [], otherShach = [], extraMincha = [], extraMaar = [];

  const items = calData.items || [];
  // Label Rosh Chodesh using the full calendar feed, including TODAY.
  // A two-day Rosh Chodesh is 30 of the previous Hebrew month followed
  // by 1 of the new month; never infer its length from future-only events.
  const roshChodeshLabels = new Map();
  const roshChodeshGroups = new Map();
  for (const item of calData.items || []) {
    if (!/^(?:holiday|roshchodesh)$/i.test(String(item.category || ""))) continue;
    const match = /^Rosh Chodesh\s+(?:(?:I|II|1|2)\s+)?(.+)$/i.exec(String(item.title || "").trim());
    if (!match) continue;
    const date = String(item.date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const month = match[1].trim();
    const key = month.toLowerCase();
    if (!roshChodeshGroups.has(key)) roshChodeshGroups.set(key, []);
    roshChodeshGroups.get(key).push({ date, month });
  }
  for (const group of roshChodeshGroups.values()) {
    group.sort((a, b) => a.date.localeCompare(b.date));
    for (let i = 0; i + 1 < group.length; i++) {
      const a = group[i], b = group[i + 1];
      if (addDays(a.date, 1) === b.date) {
        roshChodeshLabels.set(`${a.date}|${a.month.toLowerCase()}`, `Rosh Chodesh I ${a.month}`);
        roshChodeshLabels.set(`${b.date}|${b.month.toLowerCase()}`, `Rosh Chodesh II ${b.month}`);
        i++;
      }
    }
  }
  const labelRoshChodesh = (title, date) => {
    const match = /^Rosh Chodesh\s+(?:(?:I|II|1|2)\s+)?(.+)$/i.exec(String(title || "").trim());
    if (!match) return title;
    const month = match[1].trim();
    // Determine the day from the Hebrew calendar rather than relying on
    // Hebcal returning both Rosh Chodesh event records in the feed.
    // The 30th of the preceding month is day I; the following 1st is day II.
    // On a one-day Rosh Chodesh, the 1st is not preceded by a 30th.
    const hebrewDay = iso => {
      const parts = new Intl.DateTimeFormat("en-u-ca-hebrew", {
        day: "numeric", month: "long", year: "numeric", timeZone: "UTC"
      }).formatToParts(new Date(`${iso}T12:00:00Z`));
      return Number(parts.find(part => part.type === "day")?.value || 0);
    };
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const day = hebrewDay(date);
      if (day === 30 && hebrewDay(addDays(date, 1)) === 1)
        return `Rosh Chodesh I ${month}`;
      if (day === 1 && hebrewDay(addDays(date, -1)) === 30)
        return `Rosh Chodesh II ${month}`;
    }
    return roshChodeshLabels.get(`${date}|${month.toLowerCase()}`) || title;
  };

  const nextParshaItem = items
    .filter(item => item?.category === "parashat" && String(item?.date || "").slice(0, 10) >= today)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))[0];
  if (nextParshaItem?.title) parshahDisplay = String(nextParshaItem.title).replace(/^Parashat\s+/i, "");

  const isExcludedObservanceTitle = (title) => {
    const t = String(title || "").trim();
    return /^(?:Sigd|Yom HaAliyah School Observance|Yitzhak Rabin Memorial Day|Ben-Gurion Day|Aliyah Day|Mimouna|Herzl Day|Jabotinsky Day|Chag HaBanot)(?:\s|$)/i.test(t);
  };


  // A service uses the weekday Amidah rain/dew blessing only on a weekday.
  // Keep Chol HaMoed as weekday for this purpose; suppress the blessing only
  // on Shabbat or an actual Yom Tov.
  const isActualYomTov = (item, day) => {
    if (String(item?.date || "").slice(0, 10) !== day) return false;
    if (String(item?.category || "") !== "holiday") return false;
    const title = String(item?.title || "");
    if (isCholHaMoedTitle(title) || /Erev|Rosh Hashana LaBehemot/i.test(title)) return false;
    return /^(?:Rosh Hashana(?:\s+(?:I|II|\d{4}))?|Yom Kippur|Pesach (?:I|II|VII|VIII)|Shavuot (?:I|II)|Sukkot (?:I|II)|Shemini Atzeret|Simchat Torah)(?:$|:)/i.test(title);
  };
  const yomTovToday = items.some(item => isActualYomTov(item, today));
  const yomTovTomorrow = items.some(item => isActualYomTov(item, tomorrow));
  const cholHaMoedToday = items.some(item =>
    String(item?.date || "").slice(0, 10) === today &&
    isCholHaMoedTitle(String(item?.title || ""))
  );
  const cholHaMoedTomorrow = items.some(item =>
    String(item?.date || "").slice(0, 10) === tomorrow &&
    isCholHaMoedTitle(String(item?.title || ""))
  );
  const isHoshanaRabaTitle = (title) => /Hoshana Rabb?a/i.test(String(title || ""));
  const hoshanaRabaToday = items.some(item =>
    String(item?.date || "").slice(0, 10) === today &&
    isHoshanaRabaTitle(item?.title)
  );
  const hoshanaRabaTomorrow = items.some(item =>
    String(item?.date || "").slice(0, 10) === tomorrow &&
    isHoshanaRabaTitle(item?.title)
  );
  const shabbatToday = wday === 7;
  const shabbatTonight = wday === 6; // Friday-night Ma'ariv belongs to Shabbat.

  // Friday-only Kabbalat Shabbat status. The shortened form is used
  // when the incoming Shabbat coincides with Yom Tov / Chol HaMoed,
  // or when Friday itself is the concluding festival day immediately
  // before Shabbat.
  let kabbalatShabbat = [];
  if (wday === 6) {
    const relevantFestival = items.some(item => {
      const itemDay = String(item.date || "").slice(0, 10);
      if (itemDay !== today && itemDay !== tomorrow) return false;
      return usesShortenedKabbalatShabbat(item.title, item.category);
    });
    kabbalatShabbat = [relevantFestival ? "Shortened Kabbalat Shabbat" : "Full Kabbalat Shabbat"];
  }

  for (const item of items) {
    const itemDate = String(item.date || "");
    const itemDay = itemDate.slice(0,10);
    const title = String(item.title || "");
    const category = String(item.category || "");

    // Original Perl proactive Shabbat scan for upcoming Shavuot / Tisha B'Av.
    if (wday === 7 && itemDay > today) {
      const away = daysBetween(today, itemDay);
      if (away <= 7) {
        if (/Shavuot I/i.test(title)) isBeforeShavuot = true;
        if (/Tish'?a?\s*B'?av/i.test(title)) isBeforeTishaBav = true;
      }
    }

    if (category === "mevarchim" || /Mevarchim/i.test(title)) {
      if (itemDay === today || (wday === 6 && itemDay === tomorrow)) {
        isMevarchim = true;
        mevarchimTitle = title;
      }
    }

    if (category === "molad" || /Molad/i.test(title)) {
      if (itemDay === today || (wday === 6 && itemDay === tomorrow)) {
        // Hebcal molad dates are expressed in Jerusalem civil clock time.
        // Prefer the explicitly supplied molad wording when available, since
        // it retains the original chalakim (seconds are not exact chalakim).
        const raw = [item.memo, item.title, item.hebrew].filter(Boolean).join(" ");
        const clock = raw.match(/(?:^|\s)(Sun(?:day)?|Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?)[,\s]+(\d{1,2}):(\d{2})\s*(am|pm)?\s*(?:and\s*)?(\d{1,3})?\s*chalakim/i);
        const iso = itemDate.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
        let day, h, m, chalakim;
        if (clock) {
          day = clock[1]; h = Number(clock[2]); m = Number(clock[3]);
          if (clock[4]) h = h % 12 + (/pm/i.test(clock[4]) ? 12 : 0);
          chalakim = clock[5] ? Number(clock[5]) : 0;
        } else if (iso) {
          // Preserve the Jerusalem wall-clock values supplied by Hebcal.
          // Do not convert to the viewer's time zone.
          day = dayName(iso[1]); h = Number(iso[2]); m = Number(iso[3]);
          chalakim = Math.round(Number(iso[4] || 0) * 3 / 10);
        } else {
          day = dayName(itemDay); h = 0; m = 0; chalakim = 0;
        }
        const mm = title.match(/Molad\s+([A-Za-z\s']+)/i);
        const monthName = mm ? mm[1].replace(/\s*\d+.*$/, "").trim() : "New Month";
        const clockHour = h % 12 || 12;
        const ampm = h >= 12 ? "pm" : "am";
        moladInfo = `Molad ${monthName}: ${day}, ${clockHour}:${String(m).padStart(2, "0")}${ampm}, 0 seconds and ${chalakim} chalakim`;
      }
    }

    if (/^(?:hebrewDate|hebdate)$/i.test(category) && itemDay === today) {
      if (/Cheshvan|Kislev|Tevet|Shvat|Adar/i.test(title)) {
        seasonalPhrase = "Mashiv HaRuach U'Morid HaGeshem";
      }
    }

    // Chanukah candle counts refer to the evening, not daytime observance.
    const chanukahCandleEvent = /^Chanukah\b/i.test(title) && /\b(?:\d+\s+Candles?|Erev)\b/i.test(title);
    // Tomorrow look-ahead.
    if (itemDay === tomorrow) {
      // Hebcal labels the first evening as Chanukah: 1 Candle on 24 Kislev.
      // That evening event must not trigger omission at Mincha on 23 Kislev.
      if (/Rosh Chodesh|Purim|Pesach|Shavuot|Sukkot|Rosh Hashana|Yom Kippur|Shushan Purim|Tu Bishvat|Lag BaOmer|Tish'?a?\s*B'?av/i.test(title) ||
          (/^Chanukah\b/i.test(title) && !chanukahCandleEvent && !/^(?:candles|havdalah)$/i.test(category))) {
        tachanunMincha = false;
      }
      // Ma'ariv follows the Hebrew day beginning tonight.  Only an actual
      // Rosh Chodesh or Yom Tov on tomorrow's Gregorian date triggers
      // Ya'aleh Veyavo; an Erev event (for example, "Erev Rosh Hashana")
      // must not do so.
      const isTomorrowRoshChodesh =
        (category === "roshchodesh" || category === "holiday") &&
        /^Rosh Chodesh(?:\s|$)/i.test(title);
      const isTomorrowActualYomTov = isActualYomTov(item, tomorrow);
      if (isTomorrowRoshChodesh || isTomorrowActualYomTov || isCholHaMoedTitle(title) || isHoshanaRabaTitle(title)) {
        hasYaalehMaariv = true;
      }
      if (!chanukahCandleEvent && /^(?:Chanukah|Purim)(?:[\s:]|$)/i.test(title)) {
        hasAlHanissimMaariv = true;
      }
    }

    if (itemDay !== today) continue;
    if (chanukahCandleEvent) continue;

    // Daytime Shacharit/Mincha/Musaf must use the Hebrew date belonging
    // to this civil day. Do not copy item.hdate from arbitrary events:
    // evening/candle events can describe the Hebrew date that begins
    // after sunset and would incorrectly advance daytime services.
    if (/^(?:hebrewDate|hebdate)$/i.test(category)) {
      hebrewDate = String(item.hdate || item.title_orig || title);
    } else if (category === "dafyomi") {
      dafYomi = title;
    } else if (/Erev Tish'?a?\s*B'?av/i.test(title)) {
      tachanunMincha = false;
      holidaysToday.push(title);
      isHoliday = true;
    } else if (category === "holiday" || category === "roshchodesh") {
      // Selected civic/commemorative observances are intentionally omitted from TODAY.
      if (!isExcludedObservanceTitle(title)) {
        holidaysToday.push(labelRoshChodesh(title, itemDay));
        isHoliday = true;
      }

      // Erev Rosh Hashanah: Selichot are said, but Tachanun is omitted
      // at Shacharit (and at Mincha). Do not treat the Erev event itself
      // as Rosh Hashanah/Yom Tov.
      if (/^Erev Rosh Hashana\b/i.test(title)) {
        tachanunToday = false;
        tachanunMincha = false;
        tachanunReason = "Erev Rosh Hashanah";
      }

      if (/Shemini Atzeret/i.test(title)) {
        seasonalPhrase = isIsraelLocation
          ? "Morid HaTal (Shacharit) / Mashiv HaRuach (Musaf)"
          : " / Mashiv HaRuach (Musaf)";
      } else if (/Pesach I:/i.test(title)) {
        seasonalPhrase = isIsraelLocation
          ? "Mashiv HaRuach (Shacharit) / Morid HaTal (Musaf)"
          : "Mashiv HaRuach (Shacharit) / ";
      } else if (!/^Erev\b/i.test(title) && /Pesach|Shavuot|Sukkot/i.test(title) && !/Sukkot Ch/i.test(title)) {
        seasonalPhrase = isIsraelLocation ? "Morid HaTal" : "";
      }

      if (/Rosh Chodesh/i.test(title)) {
        tachanunToday = false; tachanunMincha = false; tachanunReason = "Rosh Chodesh";
        hasYaalehShach = true; hasYaalehMincha = true;
        hallelShach.push("Half Hallel");
        torahShach.push("Torah: 4 Aliyot");
        musafDisplay = "Rosh Chodesh";
      } else if (/Chanukah/i.test(title)) {
        tachanunToday = false; tachanunMincha = false; tachanunReason = "Chanukah";
        hasAlHanissimShach = true; hasAlHanissimMincha = true;
        hallelShach.push("Full Hallel");
        torahShach.push("Torah: 3 Aliyot");
      } else if (/Purim/i.test(title) && !/Katan/i.test(title)) {
        tachanunToday = false; tachanunMincha = false; tachanunReason = "Purim";
        hasAlHanissimShach = true; hasAlHanissimMincha = true; hasAlHanissimMaariv = true;
        torahShach.push("Torah: 3 Aliyot");
        otherShach.push("Megillah Reading");
        extraMaar.push("Megillah Reading");
      } else if (/Fast|Tzom|Asara|Ta'anit|Tish'?a?\s*B'?av/i.test(title)) {
        if (/Tish'?a?\s*B'?av/i.test(title)) {
          tachanunToday = false; tachanunMincha = false; tachanunReason = "Tisha B'Av";
          otherShach.push("Kinnot Reading");
          torahShach.push("Torah: 3 Aliyot");
          extraMincha.push("Torah: 3 Aliyot", "Nachem", "Aneinu");
        } else {
          otherShach.push("Selichot");
          torahShach.push("Torah: 3 Aliyot");
          extraMincha.push("Torah: 3 Aliyot", "Aneinu");
        }
      } else if (/^Rosh Hashana\b/i.test(title) && !/LaBehemot/i.test(title)) {
        tachanunToday = false; tachanunMincha = false; tachanunReason = "Rosh Hashanah";
        otherShach.push("Festival Amidah");
        extraMincha.push("Festival Amidah");
        torahShach.push("Torah: Special Festival Reading");
        musafDisplay = "Rosh Hashanah";
      } else if (/^Yom Kippur\b/i.test(title)) {
        tachanunToday = false; tachanunMincha = false; tachanunReason = "Yom Kippur";
        otherShach.push("Festival Amidah");
        extraMincha.push("Festival Amidah");
        torahShach.push("Torah: Special Festival Reading");
        musafDisplay = "Yom Kippur";
      } else if (!/^Erev\b/i.test(title) && /Pesach|Shavuot|Sukkot|Shemini Atzeret|Simchat Torah/i.test(title)) {
        tachanunToday = false; tachanunMincha = false; tachanunReason = "Yom Tov / Chol HaMoed";
        if (isCholHaMoedTitle(title) || isHoshanaRabaTitle(title)) {
          hasYaalehShach = true; hasYaalehMincha = true;
        } else {
          otherShach.push("Festival Amidah");
          extraMincha.push("Festival Amidah");
        }
        const hallelType = /Pesach I|Pesach II|Sukkot|Shemini|Simchat/i.test(title) ? "Full Hallel" : "Half Hallel";
        hallelShach.push(hallelType);
        torahShach.push("Torah: Special Festival Reading");
        musafDisplay = "Festival";
      }
    }
  }

  if (!hebrewDate && calData.description) {
    hebrewDate = String(calData.description).replace(/^Hebcal\s+/, "");
  }
  hebrewDate ||= "Hebrew Date Unavailable";

  // Erev Chanukah: omit Tachanun at Mincha, but not at Shacharit.
  const chanukahDate = parseHebrewDate(hebrewDate);
  if (chanukahDate.day === 24 && /^Kislev$/i.test(chanukahDate.month)) {
    tachanunMincha = false;
    hasAlHanissimMaariv = true;
  }

  // Original explicit date overrides.
  if (/^8(?:th)?\s+(?:of\s+)?(?:Av|Menachem\s+Av)/i.test(hebrewDate)) {
    tachanunMincha = false;
  } else if (/^9(?:th)?\s+(?:of\s+)?(?:Av|Menachem\s+Av)/i.test(hebrewDate)) {
    tachanunToday = false; tachanunMincha = false; tachanunReason = "Tisha B'Av";
    if (!otherShach.includes("Kinnot Reading")) otherShach.push("Kinnot Reading");
    if (!torahShach.length) torahShach.push("Torah: 3 Aliyot");
    if (!extraMincha.includes("Nachem")) extraMincha.push("Torah: 3 Aliyot", "Nachem", "Aneinu");
  }

  // Standard weekday Torah reading: Monday and Thursday Shacharit.
  // Do not add it when a special-day Torah reading has already been assigned.
  if ((wday === 2 || wday === 5) && !torahShach.length) {
    torahShach.push("Torah: 3 Aliyot");
  }

  // Friday / Shabbat overrides.
  if (wday === 6) {
    tachanunMincha = false;
  } else if (wday === 7) {
    tachanunToday = false; tachanunMincha = false;
    if (!yomTovToday) {
      tachanunReason = "Shabbat";
      torahShach.push("Torah: 7 Aliyot (Weekly Parshah)");
    } else {
      tachanunReason = "Shabbat / Yom Tov";
    }
    if (isBeforeShavuot || isBeforeTishaBav) torahShach.push("Av Harachamim");
    extraMincha.push("Torah: 3 Aliyot");

    // Motzaei Shabbat: when the incoming evening uses the weekday Amidah,
    // show whether Vi'hi Noam is recited immediately after the Amidah entry.
    // Ashkenazic practice omits Vi'hi Noam when an actual Yom Tov occurs on
    // a weekday (Sunday-Friday) during the coming week.
    if (!yomTovTomorrow) {
      extraMaar.push("Weekday Amidah (with Atah Chonantanu)");
      const weekdayYomTovComing = Array.from({length: 6}, (_, i) => addDays(today, i + 1))
        .some(day => items.some(item => isActualYomTov(item, day)));
      extraMaar.push(weekdayYomTovComing ? "No Vi'hi Noam" : "Vi'hi Noam");
    } else {
      // When Motzaei Shabbat is also the beginning of Yom Tov, Ma'ariv
      // uses the Festival Amidah rather than the weekday Amidah.
      extraMaar.push("Festival Amidah", "Va\'Todiainu");
    }

    musafDisplay = musafDisplay ? `${musafDisplay} + Shabbat` : "Shabbat";
  }

  let shachSeason, musafSeason, minchaSeason, maarivSeason;
  if (seasonalPhrase.includes(" / ")) {
    const parts = seasonalPhrase.split(" / ");
    shachSeason = parts[0].replace(/ \(Shacharit\)/g, "");
    musafSeason = parts[1].replace(/ \(Musaf\)/g, "");
    minchaSeason = musafSeason; maarivSeason = musafSeason;
  } else {
    shachSeason = musafSeason = minchaSeason = maarivSeason = seasonalPhrase;
  }

  // In this dashboard's minhag, Morid HaTal is displayed only in Israel.
  // Mashiv HaRuach remains location-independent.
  if (!isIsraelLocation) {
    if (/Morid HaTal/i.test(shachSeason)) shachSeason = "";
    if (/Morid HaTal/i.test(musafSeason)) musafSeason = "";
    if (/Morid HaTal/i.test(minchaSeason)) minchaSeason = "";
    if (/Morid HaTal/i.test(maarivSeason)) maarivSeason = "";
  }

  // Rain/dew blessing logic, ported from Perl.
  const currentHebrew = parseHebrewDate(hebrewDate);
  let hDay = currentHebrew.day || 1;
  let hMonth = currentHebrew.month || "";

  const hoshanotMusaf = /^Tishrei$/i.test(hMonth)
    ? hoshanotForSukkotDay(hDay, wday)
    : "";

  // Ma'ariv belongs to the Hebrew date that begins this evening. Use the
  // next Gregorian day's Hebcal hdate rather than inferring it from today's
  // displayed Hebrew date. This is especially important on 30 Av, when
  // Ma'ariv is already 1 Elul (the second night of Rosh Chodesh Elul).
  const tomorrowHebrewDate = hebrewDateForGregorianDay(items, tomorrow);
  const tomorrowHebrew = parseHebrewDate(tomorrowHebrewDate);

  // Determine Chanukah from the civil date, independently of candle events.
  // Kislev 25 through eight consecutive Hebrew calendar days.
  const isChanukahDate = iso => {
    const formatter = new Intl.DateTimeFormat("en-u-ca-hebrew", {
      day: "numeric", month: "long", timeZone: "UTC"
    });
    const date = new Date(`${iso}T12:00:00Z`);
    for (let offset = 0; offset < 8; offset++) {
      const parts = formatter.formatToParts(new Date(date.getTime() - offset * 86400000));
      if (parts.find(p => p.type === "month")?.value === "Kislev" &&
          Number(parts.find(p => p.type === "day")?.value) === 25) return true;
    }
    return false;
  };
  const chanukahToday = isChanukahDate(today);
  const chanukahTomorrow = isChanukahDate(tomorrow);
  if (chanukahToday) {
    // TODAY shows the festival name without the candle/day number.
    const chanukahIndex = holidaysToday.findIndex(title => /^Chanukah\b/i.test(title));
    for (let i = holidaysToday.length - 1; i >= 0; i--) {
      if (/^Chanukah\b/i.test(holidaysToday[i])) holidaysToday.splice(i, 1);
    }
    holidaysToday.splice(chanukahIndex < 0 ? holidaysToday.length : chanukahIndex, 0, "Chanukah");
    isHoliday = true;
    hasAlHanissimShach = true;
    hasAlHanissimMincha = true;
    tachanunToday = false;
    tachanunMincha = false;
    tachanunReason = "Chanukah";
    // Full Hallel takes precedence over Rosh Chodesh Half Hallel.
    hallelShach.splice(0, hallelShach.length, "Full Hallel");
    // Preserve the four aliyot on Rosh Chodesh and seven on Shabbat.
    if (wday === 7 || hasYaalehShach) {
      for (let i = torahShach.length - 1; i >= 0; i--) {
        if (torahShach[i] === "Torah: 3 Aliyot") torahShach.splice(i, 1);
      }
    } else if (!torahShach.includes("Torah: 3 Aliyot")) {
      torahShach.push("Torah: 3 Aliyot");
    }
  }
  if (chanukahTomorrow) hasAlHanissimMaariv = true;

  // Aseret Yemei Teshuvah (1-10 Tishrei).  Daytime services use today's
  // Hebrew date; Ma'ariv uses the Hebrew date that begins this evening.
  const isTenDaysDate = (h) => /Tishrei/i.test(String(h?.month || "")) && Number(h?.day || 0) >= 1 && Number(h?.day || 0) <= 10;
  const tenDaysToday = isTenDaysDate(currentHebrew);
  const tenDaysTonight = isTenDaysDate(tomorrowHebrew);
  const isErevYomKippurToday = /Tishrei/i.test(hMonth) && hDay === 9;
  const isYomKippurToday = /Tishrei/i.test(hMonth) && hDay === 10;
  const isYomKippurTonight = /Tishrei/i.test(String(tomorrowHebrew.month || "")) && Number(tomorrowHebrew.day || 0) === 10;

  // End-of-Torah-cycle display in TODAY. Hebcal's next regular parashat event
  // skips Simchat Torah, but during this period we want to show the special
  // Simchat Torah reading until the cycle restarts with Bereshit.
  const simchatTorahDay = isIsraelLocation ? 22 : 23;
  if (/Tishrei/i.test(hMonth) && hDay >= 11 && hDay < simchatTorahDay) {
    parshahDisplay = "Ve'zot Ha'Berachah";
  } else if (/Tishrei/i.test(hMonth) && hDay === simchatTorahDay) {
    parshahDisplay = "Ve'zot He'Berachah / Bereshit";
  }

  // Tachanun is omitted from Erev Yom Kippur through the day after
  // Simchat Torah on ordinary weekdays.  The end date is location-aware:
  // 23 Tishrei in Israel and 24 Tishrei in the Diaspora.  Do not create
  // an omission notice on Shabbat or on an actual Festival/Yom Tov day.
  const postYomKippurTachanunEnd = isIsraelLocation ? 23 : 24;
  const isTachanunOmissionSeason =
    /Tishrei/i.test(hMonth) &&
    hDay >= 9 &&
    hDay <= postYomKippurTachanunEnd &&
    !shabbatToday &&
    !yomTovToday;
  if (isTachanunOmissionSeason) {
    tachanunToday = false;
    tachanunMincha = false;
    tachanunReason = "Erev Yom Kippur through after Simchat Torah";
  }

  // The Diaspora transition is on the evening before December 5
  // (December 6 before a civil leap year). Daytime services use the
  // current civil date; Ma'ariv uses the following civil date.
  const rainBlessingFor = (iso, hebrew) => {
    const [year, month, day] = iso.split("-").map(Number);
    const hm = hebrew.month, hd = Number(hebrew.day);
    const israelRain = /Kislev|Tevet|Shvat|Shevat|Adar/i.test(hm) ||
      (/Cheshvan|Heshvan/i.test(hm) && hd >= 7) ||
      (/Nisan/i.test(hm) && hd < 15);
    const nextYear = year + 1;
    const nextLeap = nextYear % 4 === 0 && (nextYear % 100 !== 0 || nextYear % 400 === 0);
    const transitionDay = nextLeap ? 6 : 5;
    const diasporaRain = (month === 12 && day >= transitionDay) ||
      (month < 4 && !/Nisan|Iyyar/i.test(hm)) ||
      (month <= 4 && /Nisan/i.test(hm) && hd < 15);
    const israel = israelRain ? "V'ten Tal U'Matar Li'vrachah" : "V'ten Berachah";
    const diaspora = diasporaRain ? "V'ten Tal U'Matar Li'vrachah" : "V'ten Berachah";
    return israel === diaspora ? israel : isIsraelLocation
      ? `${israel} (Diaspora: ${diaspora})`
      : `${diaspora} (Israel: ${israel})`;
  };
  const rainDew = rainBlessingFor(today, {month: hMonth, day: hDay});
  const rainDewMaariv = rainBlessingFor(tomorrow, tomorrowHebrew);

  if (shachSeason) shachElements.push(shachSeason);
  if (!shabbatToday && !yomTovToday) shachElements.push(rainDew);
  // Festival Amidah itself already incorporates Ya'aleh Veyavo.
  const shachHasFestivalAmidah = otherShach.some(x => /^Festival Amidah$/i.test(x));
  if (hasYaalehShach && !shachHasFestivalAmidah) shachElements.push("Ya'aleh Veyavo");
  if (hasAlHanissimShach) shachElements.push("Al Ha'Nissim");
  shachElements.push(...hallelShach, ...otherShach);
  if (!tachanunToday && wday !== 7 && !yomTovToday) shachElements.push("No Tachanun");
  shachElements.push(...torahShach);

  // Psalm 27 (Le'David): from Rosh Chodesh Elul through Shemini Atzeret.
  // Shacharit follows today's Hebrew date. Ma'ariv follows the Hebrew date
  // that begins this evening, so use tomorrowHebrew rather than today's date.
  // Keep Le'David last in each applicable list.
  const isLeDavidDay = /Elul/i.test(hMonth) || (/Tishrei/i.test(hMonth) && hDay <= 22);
  const isLeDavidMaariv =
    /Elul/i.test(tomorrowHebrew.month) ||
    (/Tishrei/i.test(tomorrowHebrew.month) && tomorrowHebrew.day <= 22);
  if (hasYaalehShach && holidaysToday.some(title => /Rosh Chodesh/i.test(title))) {
    shachElements.push("Barchi Nafshi");
  }
  if (isLeDavidDay) shachElements.push("Le'David");

  // Ashkenazic Selichot before Rosh Hashanah: begin on Sunday morning
  // following Leil Selichot. If the nearest Sunday would provide fewer
  // than four mornings before Rosh Hashanah, begin one Sunday earlier.
  // Fast-day Selichot may already have been added above. In either case,
  // keep Selichot as the first Shacharit entry.
  const roshHashanaI = items.find(item => {
    const title = String(item.title || "");
    return item.category === "holiday" &&
      /^Rosh Hashana\b/i.test(title) &&
      !/LaBehemot/i.test(title);
  });
  let preRoshHashanaSelichot = false;
  if (roshHashanaI && wday !== 7) {
    const rhDate = String(roshHashanaI.date || "").slice(0, 10);
    if (rhDate) {
      const rh = new Date(`${rhDate}T12:00:00Z`);
      const rhWeekday = rh.getUTCDay(); // Sun=0 ... Sat=6
      let daysBackToSunday = rhWeekday;
      if (daysBackToSunday < 4) daysBackToSunday += 7;
      const start = new Date(rh.getTime() - daysBackToSunday * 86400000);
      const startIso = start.toISOString().slice(0, 10);
      preRoshHashanaSelichot = today >= startIso && today < rhDate;
    }
  }
  if (wday !== 7 && (preRoshHashanaSelichot || otherShach.some(x => /^Selichot$/i.test(x)))) {
    for (let i = shachElements.length - 1; i >= 0; i--) {
      if (/^Selichot$/i.test(shachElements[i])) shachElements.splice(i, 1);
    }
    shachElements.unshift("Selichot");
  }

  if (minchaSeason) minchaElements.push(minchaSeason);
  if (!shabbatToday && !yomTovToday) minchaElements.push(rainDew);
  const minchaHasFestivalAmidah = extraMincha.some(x => /^Festival Amidah$/i.test(x));
  if (hasYaalehMincha && !minchaHasFestivalAmidah) minchaElements.push("Ya'aleh Veyavo");
  if (hasAlHanissimMincha) minchaElements.push("Al Ha'Nissim");
  if (wday === 7 && minchaHasFestivalAmidah) {
    // On Shabbat/Yom Tov, show the Shabbat-afternoon Torah reading before the Festival Amidah.
    minchaElements.push(...extraMincha.filter(x => /^Torah:/i.test(x)));
    minchaElements.push(...extraMincha.filter(x => !/^Torah:/i.test(x)));
  } else {
    minchaElements.push(...extraMincha);
  }

  // Shabbat-afternoon seasonal study/Tehillim custom (Ashkenaz).
  // Hebcal's dpa=on feed supplies the correct Pirkei Avot chapter(s)
  // between Pesach and Rosh Hashanah. In the winter, Barchi Nafshi
  // begins on Shabbat Bereishit. Shabbat HaGadol uses Avadim Hayinu instead.
  if (wday === 7) {
    const pirkeiItem = items.find(item =>
      String(item.date || "").slice(0, 10) === today &&
      /^Pirkei Avot\s+/i.test(String(item.title || ""))
    );

    if (pirkeiItem) {
      const raw = String(pirkeiItem.title || "").trim();
      const m = raw.match(/^Pirkei Avot\s+([0-9]+)(?:-([0-9]+))?$/i);
      if (m) {
        minchaElements.push(m[2]
          ? `Pirkei Avot: Chapters ${m[1]}-${m[2]}`
          : `Pirkei Avot: Chapter ${m[1]}`);
      } else {
        minchaElements.push(raw);
      }
    } else {
      const shabbatHaGadol = items.some(item =>
        String(item.date || "").slice(0, 10) === today &&
        /Shabbat HaGadol/i.test(String(item.title || ""))
      );
      const shabbatShuva = items.some(item =>
        String(item.date || "").slice(0, 10) === today &&
        /Shabbat Shuva/i.test(String(item.title || ""))
      );
      const isBereishitOrWinter =
        /(?:Parashat|Parashas) Bereshit/i.test(parshahDisplay) ||
        /Cheshvan|Kislev|Tevet|Shevat|Adar|Nisan/i.test(hMonth) ||
        (/Tishrei/i.test(hMonth) && hDay >= 24);

      if (shabbatHaGadol) {
        minchaElements.push("Avadim Hayinu (instead of Barchi Nafshi)");
      } else if (!shabbatShuva && isBereishitOrWinter) {
        minchaElements.push("Barchi Nafshi");
      }
    }
  }

  if (wday === 7) {
    // Tzidkatechah is omitted not only on Shabbat coinciding with a
    // special day, but also when the following day is Rosh Chodesh or
    // Yom Tov.  For example, Shabbat 29 Tishrei 5787 precedes Rosh
    // Chodesh Cheshvan, so it must show the omission notice.
    const tomorrowIsRoshChodesh = Number(tomorrowHebrew.day) === 30 ||
      items.some(item => String(item.date || "").slice(0, 10) === tomorrow &&
        /^Rosh Chodesh(?:\s|$)/i.test(String(item.title || "")));
    const tzidkatechahOmitted = chanukahToday || chanukahTomorrow || yomTovToday || yomTovTomorrow ||
      tomorrowIsRoshChodesh || holidaysToday.some(title =>
        /Rosh Chodesh|Chanukah|Purim|Rosh Hashana|Yom Kippur|Pesach|Shavuot|Sukkot|Shemini Atzeret|Simchat Torah/i.test(title)
      );
    if (tzidkatechahOmitted) minchaElements.push("Omit: Tzidkatechah");
  }

  if ((!tachanunMincha || !tachanunToday) && wday !== 7 && !yomTovToday) minchaElements.push("No Tachanun");
  if (tenDaysToday && wday !== 6 && wday !== 7 && !isErevYomKippurToday) minchaElements.push("Avinu Malkeinu");

  // At the conclusion of an actual Yom Tov, Ma'ariv returns to the weekday
  // Amidah.  Atah Chonantanu is included in that first item.  This also
  // applies when the following day is Chol HaMoed.
  const yomTovConcludesTonight = yomTovToday && !yomTovTomorrow && !shabbatTonight;
  if (yomTovConcludesTonight) maarivElements.push("Weekday Amidah (with Atah Chonantanu)");
  if (maarivSeason) maarivElements.push(maarivSeason);
  if (!shabbatTonight && !yomTovTomorrow) maarivElements.push(rainDewMaariv);
  if (yomTovTomorrow) maarivElements.push("Festival Amidah");
  if (hasYaalehMaariv && !yomTovTomorrow) maarivElements.push("Ya'aleh Veyavo");
  if (hasAlHanissimMaariv) maarivElements.push("Al Ha'Nissim");
  maarivElements.push(...extraMaar.filter(x => x !== "Festival Amidah"));
  // In the Ashkenaz rite, Avinu Malkeinu is also recited at Yom Kippur Ma'ariv.
  if (isYomKippurTonight && !shabbatTonight) maarivElements.push("Avinu Malkeinu");
  if (isLeDavidMaariv) maarivElements.push("Le'David");

  // Chol HaMoed uses the weekday Amidah, not Festival Amidah.  Ya'aleh
  // Veyavo is placed immediately after V'ten Berachah / V'ten Tal U'Matar.
  const normalizeCholHaMoedService = (elements, active) => {
    if (!active) return;
    for (let i = elements.length - 1; i >= 0; i--) {
      if (/^Festival Amidah(?: \+ Shabbat)?$/i.test(String(elements[i])) ||
          /^Ya(?:'|’)aleh Veyavo$/i.test(String(elements[i]))) {
        elements.splice(i, 1);
      }
    }
    const vtenIndex = elements.findIndex(x => /V'ten (?:Berachah|Tal U'Matar)/i.test(String(x)));
    if (vtenIndex >= 0) elements.splice(vtenIndex + 1, 0, "Ya'aleh Veyavo");
    else elements.push("Ya'aleh Veyavo");
  };
  normalizeCholHaMoedService(shachElements, cholHaMoedToday || hoshanaRabaToday);
  normalizeCholHaMoedService(minchaElements, cholHaMoedToday || hoshanaRabaToday);
  normalizeCholHaMoedService(maarivElements, cholHaMoedTomorrow || hoshanaRabaTomorrow);

  // Ma'ariv at the end of Hoshana Raba begins Shemini Atzeret.
  // Force the Festival Amidah even if the next-day holiday title was not
  // recognized by the generic Yom Tov look-ahead.  The Shabbat suffix is
  // applied later by markFestivalAmidahForShabbat().
  if (hoshanaRabaToday) {
    for (let i = maarivElements.length - 1; i >= 0; i--) {
      if (/^Weekday Amidah(?: \(with Atah Chonantanu\))?$/i.test(String(maarivElements[i])) ||
          /^Ya(?:'|’)aleh Veyavo$/i.test(String(maarivElements[i]))) {
        maarivElements.splice(i, 1);
      }
    }
    if (!maarivElements.some(x => /^Festival Amidah(?: \+ Shabbat)?$/i.test(String(x)))) {
      maarivElements.unshift("Festival Amidah");
    }
  }

  // Final Ten Days ordering. On weekday Amidah services, Ha'Melech Ha'Kadosh
  // is placed immediately before the seasonal insertion: before Morid HaTal
  // in Israel, otherwise before V'ten Berachah / V'ten Tal U'Matar.
  // Festival services retain the previously requested Festival Amidah ->
  // Ha'Melech Ha'Kadosh adjacency because the weekday seasonal insertion is absent.
  const placeHaMelechForService = (elements, tenDays, isIsrael) => {
    const label = "Ha'Melech Ha'Kadosh";
    for (let i = elements.length - 1; i >= 0; i--) {
      if (elements[i] === label) elements.splice(i, 1);
    }
    if (!tenDays) return;
    let targetIndex = -1;
    if (isIsrael) {
      targetIndex = elements.findIndex(x => /Morid HaTal/i.test(String(x)));
    } else {
      targetIndex = elements.findIndex(x => /V'ten (?:Berachah|Tal U'Matar)/i.test(String(x)));
    }
    if (targetIndex >= 0) {
      elements.splice(targetIndex, 0, label);
      return;
    }
    const festivalIndex = elements.findIndex(x => /^Festival Amidah$/i.test(String(x)));
    if (festivalIndex >= 0) elements.splice(festivalIndex + 1, 0, label);
    else elements.unshift(label);
  };

  // Fast-day Mincha on a weekday: Torah reading first, then Aneinu, then Sim Shalom.
  if (wday !== 7) {
    for (let i = minchaElements.length - 1; i >= 0; i--) {
      if (/^Aneinu \(and Avinu Malkeinu\)$/i.test(String(minchaElements[i]))) minchaElements[i] = "Aneinu";
      if (/^Sim Shalom$/i.test(String(minchaElements[i]))) minchaElements.splice(i, 1);
    }

    const vaychalLabel = "Torah: 3 Aliyot";
    const vaychalIndex = minchaElements.findIndex(x => String(x) === vaychalLabel);
    if (vaychalIndex >= 0) {
      minchaElements.splice(vaychalIndex, 1);
      minchaElements.unshift(vaychalLabel);
    }

    const aneinuIndex = minchaElements.findIndex(x => /^Aneinu$/i.test(String(x)));
    if (aneinuIndex >= 0) minchaElements.splice(aneinuIndex + 1, 0, "Sim Shalom");
  }

  // Weekday Shacharit: when Avinu Malkeinu is said, place it immediately
  // after V'ten Berachah / V'ten Tal U'Matar.
  const shachAvinuMalkeinu = tenDaysToday && wday !== 7 && !isErevYomKippurToday;
  if (shachAvinuMalkeinu) {
    for (let i = shachElements.length - 1; i >= 0; i--) {
      if (/^Avinu Malkeinu$/i.test(String(shachElements[i]))) shachElements.splice(i, 1);
    }
    const vtenIndex = shachElements.findIndex(x => /V'ten (?:Berachah|Tal U'Matar)/i.test(String(x)));
    if (vtenIndex >= 0) shachElements.splice(vtenIndex + 1, 0, "Avinu Malkeinu");
    else shachElements.push("Avinu Malkeinu");
  }

  placeHaMelechForService(shachElements, tenDaysToday, isIsraelLocation);
  placeHaMelechForService(minchaElements, tenDaysToday, isIsraelLocation);
  placeHaMelechForService(maarivElements, tenDaysTonight, isIsraelLocation);

  // Normalize all Tachanun omission wording.
  for (const serviceElements of [shachElements, minchaElements, maarivElements]) {
    for (let i = 0; i < serviceElements.length; i++) {
      if (/^No Tachanun$/i.test(String(serviceElements[i]))) serviceElements[i] = "Omit: Tachanun";
    }
  }

  // Erev Yom Kippur Shacharit ordering (9 Tishrei).
  // 1) Selichot is the very first item.
  // 2) Omit Mizmor Le'Todah follows Selichot.
  // 3) Al Cheit is not displayed in Shacharit.
  // 4) Omit: Tachanun immediately follows V'ten Berachah / V'ten Tal U'Matar.
  // 5) Omit La'menatsayach immediately precedes Le'David.
  if (isErevYomKippurToday) {
    const removeMatching = (re) => {
      for (let i = shachElements.length - 1; i >= 0; i--) {
        if (re.test(String(shachElements[i]))) shachElements.splice(i, 1);
      }
    };

    removeMatching(/^Selichot$/i);
    removeMatching(/^Omit: Mizmor Le'Todah$/i);
    removeMatching(/^Omit: Tachanun$/i);
    removeMatching(/^Omit: La'menatsayach$/i);
    removeMatching(/^Al Cheit$/i);

    shachElements.unshift("Selichot", "Omit: Mizmor Le'Todah");

    const vtenIndex = shachElements.findIndex(x => /V'ten (?:Berachah|Tal U'Matar)/i.test(String(x)));
    if (vtenIndex >= 0) shachElements.splice(vtenIndex + 1, 0, "Omit: Tachanun");
    else shachElements.push("Omit: Tachanun");

    const leDavidIndex = shachElements.findIndex(x => /^Le'David$/i.test(String(x)));
    if (leDavidIndex >= 0) shachElements.splice(leDavidIndex, 0, "Omit: La'menatsayach");
    else shachElements.push("Omit: La'menatsayach");
  }

  // Erev Yom Kippur Mincha ordering (9 Tishrei): Al Cheit belongs
  // between V'ten Berachah / V'ten Tal U'Matar and Omit: Tachanun.
  if (isErevYomKippurToday) {
    for (let i = minchaElements.length - 1; i >= 0; i--) {
      if (/^Al Cheit$/i.test(String(minchaElements[i]))) minchaElements.splice(i, 1);
      if (/^Omit: Tachanun$/i.test(String(minchaElements[i]))) minchaElements.splice(i, 1);
    }
    const minchaVtenIndex = minchaElements.findIndex(x => /V'ten (?:Berachah|Tal U'Matar)/i.test(String(x)));
    if (minchaVtenIndex >= 0) minchaElements.splice(minchaVtenIndex + 1, 0, "Al Cheit", "Omit: Tachanun");
    else minchaElements.push("Al Cheit", "Omit: Tachanun");
  }

  // Ma'ariv after Yom Kippur / Neilah: Atah Chonantanu is shown
  // immediately before V'ten Berachah / V'ten Tal U'Matar.
  if (isYomKippurToday) {
    for (let i = maarivElements.length - 1; i >= 0; i--) {
      if (/^Atah Chonantanu$/i.test(String(maarivElements[i]))) maarivElements.splice(i, 1);
    }
    const yomKippurMaarivVtenIndex = maarivElements.findIndex(x =>
      /V'ten (?:Berachah|Tal U'Matar)/i.test(String(x))
    );
    if (yomKippurMaarivVtenIndex >= 0) {
      maarivElements.splice(yomKippurMaarivVtenIndex, 0, "Atah Chonantanu");
    } else {
      maarivElements.push("Atah Chonantanu");
    }
  }

  // Yom Kippur Mincha begins with the Torah reading and Maftir Yonah.
  if (isYomKippurToday) {
    for (let i = minchaElements.length - 1; i >= 0; i--) {
      if (/^(?:Torah reading \(3 aliyot\)|Maftir Yonah)$/i.test(String(minchaElements[i]))) {
        minchaElements.splice(i, 1);
      }
    }
    minchaElements.unshift("Torah Reading (3 aliyot)", "Maftir Yonah");
  }


  // In Shacharit, Full Hallel must immediately follow Festival Amidah.
  {
    const festivalIndex = shachElements.findIndex(x => /^Festival Amidah$/i.test(String(x)));
    const hallelIndex = shachElements.findIndex(x => /^Full Hallel$/i.test(String(x)));
    if (festivalIndex >= 0 && hallelIndex >= 0) {
      shachElements.splice(hallelIndex, 1);
      const newFestivalIndex = shachElements.findIndex(x => /^Festival Amidah$/i.test(String(x)));
      shachElements.splice(newFestivalIndex + 1, 0, "Full Hallel");
    }
  }

  // When a Festival Amidah coincides with Shabbat, make the Shabbat component explicit.
  // Friday-night Ma'ariv belongs to Shabbat; Saturday Shacharit and Mincha are Shabbat services.
  const markFestivalAmidahForShabbat = (elements) => {
    for (let i = 0; i < elements.length; i++) {
      if (/^Festival Amidah$/i.test(String(elements[i]))) {
        elements[i] = "Festival Amidah + Shabbat";
      }
    }
  };
  if (shabbatToday) {
    markFestivalAmidahForShabbat(shachElements);
    markFestivalAmidahForShabbat(minchaElements);
  }
  if (shabbatTonight) {
    markFestivalAmidahForShabbat(maarivElements);
  }

  // On weekday Chol HaMoed Shacharit, Omit: La'menatsayach follows
  // Torah: Special Festival Reading immediately.
  if (cholHaMoedToday && !shabbatToday) {
    for (let i = shachElements.length - 1; i >= 0; i--) {
      if (/^Omit: La'menatsayach$/i.test(String(shachElements[i]))) shachElements.splice(i, 1);
    }
    const specialFestivalTorahIndex = shachElements.findIndex(x =>
      /^Torah: Special Festival Reading$/i.test(String(x))
    );
    if (specialFestivalTorahIndex >= 0) {
      shachElements.splice(specialFestivalTorahIndex + 1, 0, "Omit: La'menatsayach");
    }
  }

  // Weekday Rosh Chodesh: the omission notice follows the four aliyot.
  if (!shabbatToday && musafDisplay === "Rosh Chodesh") {
    for (let i = shachElements.length - 1; i >= 0; i--) {
      if (/^Omit: La'menatsayach$/i.test(String(shachElements[i]))) shachElements.splice(i, 1);
    }
    const fourAliyot = shachElements.findIndex(x => /^Torah: 4 Aliyot$/i.test(String(x)));
    if (fourAliyot >= 0) shachElements.splice(fourAliyot + 1, 0, "Omit: La'menatsayach");
  }

  // Hoshana Raba Shacharit begins with the extended Pesukei De'zimrah sequence.
  // It otherwise follows the Chol HaMoed weekday-Amidah pattern.
  if (hoshanaRabaToday) {
    for (let i = shachElements.length - 1; i >= 0; i--) {
      if (/^(?:Extended Pesukei De'zimrah|Omit: Nishmat)$/i.test(String(shachElements[i]))) {
        shachElements.splice(i, 1);
      }
    }
    shachElements.unshift("Extended Pesukei De'zimrah", "Omit: Nishmat");
  }


  // Explicit Shemini Atzeret / Simchat Torah and seasonal Mashiv Ha'Ruach rules.
  const isSheminiAtzeretToday = /Tishrei/i.test(hMonth) && hDay === 22;
  const isSimchatTorahToday = /Tishrei/i.test(hMonth) && hDay === (isIsraelLocation ? 22 : 23);
  const isPesachFirstDayToday = /Nisan/i.test(hMonth) && hDay === 15;

  // On Shemini Atzeret and Simchat Torah, Shacharit and Mincha use the Festival Amidah.
  // Shabbat wording is applied later by markFestivalAmidahForShabbat().
  if (isSheminiAtzeretToday || isSimchatTorahToday) {
    const festivalLabel = shabbatToday ? "Festival Amidah + Shabbat" : "Festival Amidah";
    const ensureFestivalAmidah = (elements) => {
      for (let i = elements.length - 1; i >= 0; i--) {
        if (/^Festival Amidah(?: \+ Shabbat)?$/i.test(String(elements[i]))) elements.splice(i, 1);
      }
      elements.unshift(festivalLabel);
    };
    ensureFestivalAmidah(shachElements);
    ensureFestivalAmidah(minchaElements);
    const fullHallelIndex = shachElements.findIndex(x => /^Full Hallel$/i.test(String(x)));
    if (fullHallelIndex >= 0) {
      shachElements.splice(fullHallelIndex, 1);
      shachElements.splice(1, 0, "Full Hallel");
    }
    musafDisplay = shabbatToday ? "Festival + Shabbat" : "Festival";
  }

  // Mashiv Ha'Ruach begins at Mincha on Shemini Atzeret and continues through
  // Shacharit on the first day of Pesach. Morid Ha'Tal is suppressed throughout.
  const isWinterMiddleMonth = (month) => /^(?:Cheshvan|Kislev|Tevet|Shevat|Adar(?: I| II)?)$/i.test(String(month || ""));
  const useMashivShacharit =
    (/Tishrei/i.test(hMonth) && hDay >= 23) ||
    isWinterMiddleMonth(hMonth) ||
    (/Nisan/i.test(hMonth) && hDay <= 15);
  const useMashivMincha =
    (/Tishrei/i.test(hMonth) && hDay >= 22) ||
    isWinterMiddleMonth(hMonth) ||
    (/Nisan/i.test(hMonth) && hDay < 15);
  const useMashivMusaf = useMashivMincha;
  const useMashivMaariv =
    (/Tishrei/i.test(String(tomorrowHebrew.month || "")) && Number(tomorrowHebrew.day || 0) >= 23) ||
    isWinterMiddleMonth(tomorrowHebrew.month) ||
    (/Nisan/i.test(String(tomorrowHebrew.month || "")) && Number(tomorrowHebrew.day || 0) <= 15);

  const replaceSeasonalMention = (elements, addMashiv) => {
    for (let i = elements.length - 1; i >= 0; i--) {
      const text = String(elements[i]);
      if (/Mashiv HaRuach U'Morid HaGeshem|Mashiv Ha'?Ruach/i.test(text) || (addMashiv && /Morid Ha'?Tal/i.test(text))) {
        elements.splice(i, 1);
      }
    }
    if (addMashiv) {
      const blessingIndex = elements.findIndex(x => /V'ten (?:Berachah|Tal U'Matar)/i.test(String(x)));
      if (blessingIndex >= 0) elements.splice(blessingIndex, 0, "Mashiv Ha'Ruach");
      else elements.push("Mashiv Ha'Ruach");
    }
  };
  replaceSeasonalMention(shachElements, useMashivShacharit);
  replaceSeasonalMention(minchaElements, useMashivMincha);
  replaceSeasonalMention(maarivElements, useMashivMaariv);

  // If Va'Todiainu is present in Ma'ariv, place it immediately after Mashiv Ha'Ruach.
  {
    let vaTodiainu = null;
    for (let i = maarivElements.length - 1; i >= 0; i--) {
      if (/^Va'?Todiainu$/i.test(String(maarivElements[i]))) {
        vaTodiainu = maarivElements[i];
        maarivElements.splice(i, 1);
      }
    }
    if (vaTodiainu) {
      const mashivIndex = maarivElements.findIndex(x => /^Mashiv Ha'Ruach$/i.test(String(x)));
      if (mashivIndex >= 0) maarivElements.splice(mashivIndex + 1, 0, vaTodiainu);
      else maarivElements.push(vaTodiainu);
    }
  }

  // On Shemini Atzeret and Simchat Torah, Full Hallel must be immediately
  // after Festival Amidah (or Festival Amidah + Shabbat). Enforce this at the
  // end of the service-normalization stage so later seasonal rules cannot
  // separate the two items.
  if (isSheminiAtzeretToday || isSimchatTorahToday) {
    for (let i = shachElements.length - 1; i >= 0; i--) {
      if (/^Full Hallel$/i.test(String(shachElements[i]))) {
        shachElements.splice(i, 1);
      }
    }
    const festivalIndex = shachElements.findIndex(x =>
      /^Festival Amidah(?: \+ Shabbat)?$/i.test(String(x))
    );
    if (festivalIndex >= 0) shachElements.splice(festivalIndex + 1, 0, "Full Hallel");
  }

  // Yizkor is always the final Shacharit item on these days.
  const isLastPesachDay = /Nisan/i.test(hMonth) && hDay === (isIsraelLocation ? 21 : 22);
  const isYizkorShavuotDay = /Sivan/i.test(hMonth) && hDay === (isIsraelLocation ? 6 : 7);
  const isYizkorDay = isYomKippurToday || isSheminiAtzeretToday || isLastPesachDay || isYizkorShavuotDay;
  if (isYizkorDay) {
    for (let i = shachElements.length - 1; i >= 0; i--) {
      if (/^Yizkor$/i.test(String(shachElements[i]))) shachElements.splice(i, 1);
    }
    shachElements.push("Yizkor");
  }
  // On Shabbat Mincha, Torah: 3 Aliyot is always the first item.
  if (shabbatToday) {
    for (let i = minchaElements.length - 1; i >= 0; i--) {
      if (/^Torah:\s*3 Aliyot$/i.test(String(minchaElements[i]))) minchaElements.splice(i, 1);
    }
    minchaElements.unshift("Torah: 3 Aliyot");
  }

  // Shabbat Mincha: keep the seasonal mention directly after the Torah reading.
  // Reposition an existing mention; do not create one when it is not applicable.
  if (shabbatToday) {
    let seasonal = null;
    for (let i = minchaElements.length - 1; i >= 0; i--) {
      if (/^(?:Mashiv Ha'?Ruach|Morid Ha'?Tal)$/i.test(String(minchaElements[i]))) {
        seasonal = minchaElements[i];
        minchaElements.splice(i, 1);
      }
    }
    if (seasonal !== null) {
      const torahIndex = minchaElements.findIndex(x => /^Torah:\s*3 Aliyot$/i.test(String(x)));
      if (torahIndex >= 0) minchaElements.splice(torahIndex + 1, 0, seasonal);
    }
  }

  // Final Saturday Ma'ariv ordering: the weekday Amidah with Havdalah leads.
  if (shabbatToday) {
    const label = "Weekday Amidah (with Atah Chonantanu)";
    if (maarivElements.some(x => String(x) === label)) {
      for (let i = maarivElements.length - 1; i >= 0; i--) {
        if (String(maarivElements[i]) === label) maarivElements.splice(i, 1);
      }
      maarivElements.unshift(label);
    }
  }

  // Shabbat Mincha: never show the La'menatsayach omission notice.
  // If Tzidkatechah is omitted, put its notice after all other Mincha
  // items, immediately before Barchi Nafshi or Pirkei Avot if present.
  if (shabbatToday) {
    let omitTzidkatechah = null;
    for (let i = minchaElements.length - 1; i >= 0; i--) {
      const label = String(minchaElements[i]);
      if (/^Omit: La'menatsayach$/i.test(label)) {
        minchaElements.splice(i, 1);
      } else if (/^Omit: Tzidkatechah$/i.test(label)) {
        omitTzidkatechah = minchaElements[i];
        minchaElements.splice(i, 1);
      }
    }
    if (omitTzidkatechah !== null) {
      const closingIndex = minchaElements.findIndex(x =>
        /^(?:Barchi Nafshi|Pirkei Avot(?:\b|:))/i.test(String(x))
      );
      minchaElements.splice(closingIndex >= 0 ? closingIndex : minchaElements.length,
        0, omitTzidkatechah);
    }
  }

  // On Yom Kippur itself, Tachanun omission notices are not displayed in any service.
  if (isYomKippurToday) {
    for (const serviceElements of [shachElements, minchaElements, maarivElements]) {
      for (let i = serviceElements.length - 1; i >= 0; i--) {
        if (/^Omit: Tachanun$/i.test(String(serviceElements[i]))) serviceElements.splice(i, 1);
      }
    }
  }

  // Tachanun omission notices are unnecessary on Shabbat and actual Yom Tov.
  if (shabbatToday || yomTovToday) {
    for (const serviceElements of [shachElements, minchaElements]) {
      for (let i = serviceElements.length - 1; i >= 0; i--) {
        if (/^Omit: Tachanun$/i.test(String(serviceElements[i]))) serviceElements.splice(i, 1);
      }
    }
  }

  // Neilah is shown as its own service on Yom Kippur, immediately after Mincha.
  const neilahElements = isYomKippurToday
    ? ["Ha'Melech Ha'Kadosh", "Ve'chotmainu", "Avinu Malkeinu"]
    : [];

  // Musaf uses an Amidah too, so Ha'Melech Ha'Kadosh applies whenever Musaf
  // exists during the Ten Days of Repentance. Avinu Malkeinu is not added
  // here as a general Musaf item.
  const musafTenDays = (musafDisplay && tenDaysToday) ? ["Ha'Melech Ha'Kadosh"] : [];

  // Keep Al Ha'Nissim immediately after Ya'aleh Veyavo or the seasonal blessing.
  for (const elements of [shachElements, minchaElements, maarivElements]) {
    const index = elements.indexOf("Al Ha'Nissim");
    if (index < 0) continue;
    const yaaleh = elements.indexOf("Ya'aleh Veyavo");
    const blessing = elements.findIndex(x => /^V'ten /i.test(String(x)));
    const mashiv = elements.findIndex(x => /^Mashiv Ha'Ruach$/i.test(String(x)));
    const anchor = Math.max(yaaleh, blessing, mashiv);
    if (anchor >= 0) {
      elements.splice(index, 1);
      elements.splice(anchor + (index < anchor ? 0 : 1), 0, "Al Ha'Nissim");
    }
  }

  // On Motzaei Shabbat during Chanukah, place Al Ha'Nissim directly
  // before the Vi'hi Noam notice, after the Amidah additions.
  if (wday === 7 && chanukahTomorrow) {
    const noam = maarivElements.findIndex(x => /^(?:No )?Vi'hi Noam$/i.test(x));
    if (noam >= 0) {
      for (let i = maarivElements.length - 1; i >= 0; i--) {
        if (maarivElements[i] === "Al Ha'Nissim") maarivElements.splice(i, 1);
      }
      const target = maarivElements.findIndex(x => /^(?:No )?Vi'hi Noam$/i.test(x));
      maarivElements.splice(target, 0, "Al Ha'Nissim");
    }
  }

  // Weekday Chanukah: omit La'menatsayach immediately after the Torah reading.
  if (chanukahToday && !shabbatToday) {
    for (let i = shachElements.length - 1; i >= 0; i--) {
      if (/^Omit: La'menatsayach$/i.test(String(shachElements[i]))) shachElements.splice(i, 1);
    }
    const torahIndex = shachElements.findIndex(x => /^Torah:/i.test(String(x)));
    if (torahIndex >= 0) shachElements.splice(torahIndex + 1, 0, "Omit: La'menatsayach");
  }

  const tachanunDisplay = !tachanunToday
    ? `No (${tachanunReason})`
    : (!tachanunMincha ? "Yes (Omitted at Mincha)" : "Yes (Standard Weekday)");

  // Candle lighting, including Plag lookup for each relevant day.
  const candleCandidates = items
    .filter(item => item.category === "candles" && String(item.date || "").slice(0,10) >= today)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")))
    .slice(0, 3);
  const candleLighting = [];
  for (const item of candleCandidates) {
    const m = String(item.date || "").match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (!m) continue;
    const iso = `${m[1]}-${m[2]}-${m[3]}`;
    const latestIso = String(item.date || "");
    const day = dayName(iso);
    const entry = { date: iso, day, text_date: humanDate(iso,{year:false}), title:item.title, latest_iso: latestIso };
    if (day === "Saturday" || /Yom Tov|Second Day|after/i.test(item.title || "")) {
      entry.type = "not_before";
      entry.not_before_iso = latestIso;
    } else {
      entry.type = "before_sunset";
      try {
        const z = await fetchJson(`${HEB}/zmanim?cfg=json&latitude=${CONFIG.latitude}&longitude=${CONFIG.longitude}&tzid=${encodeURIComponent(CONFIG.timezone)}&date=${iso}`);
        entry.earliest_plag_iso = z?.times?.plagHaMincha || "";
      } catch {
        entry.earliest_plag_iso = "";
      }
    }
    candleLighting.push(entry);
  }

  const zmanKeys = ["alotHaShachar","misheyakir","sunrise","sofZmanShmaMGA","sofZmanShma","sofZmanTfillaMGA","sofZmanTfilla","chatzot","minchaGedola","minchaKetana","plagHaMincha","sunset","tzeit42min","chatzotNight"];
  const tefillinWornToday = !shabbatToday && !yomTovToday;
  const labels = {
    alotHaShachar:"Alot HaShachar (Dawn)", misheyakir:tefillinWornToday ? "Misheyakir (Tallit and Tefillin)" : "Misheyakir (Tallit)", sunrise:"Netz Hachamah (Sunrise)",
    sofZmanShmaMGA:"Sof Zman Shma (MGA)", sofZmanShma:"Sof Zman Shma (Gra)", sofZmanTfillaMGA:"Sof Zman Tefillah (MGA)", sofZmanTfilla:"Sof Zman Tefillah (Gra)",
    chatzot:"Chatzot (Midday)", minchaGedola:"Mincha Gedolah", minchaKetana:"Mincha Ketanah",
    plagHaMincha:"Plag HaMincha", sunset:"Shkiat HaChamah (Sunset)", tzeit42min:"Tzeit HaKochavim (42m)", chatzotNight:"Chatzot (Midnight)",
  };
  // Calculate the upcoming nighttime Chatzot as the midpoint between
  // today's sunset and tomorrow's sunrise. This avoids ambiguity in the
  // civil-date association of Hebcal's chatzotNight field and guarantees
  // that the displayed midnight belongs to the night that follows today's
  // sunset.
  const sunsetIsoForMidnight = zmanimData.times?.sunset || "";
  const tomorrowSunriseIso = zmanimTomorrowData.times?.sunrise || "";
  let upcomingChatzotNight = "";
  if (sunsetIsoForMidnight && tomorrowSunriseIso) {
    const sunsetMs = new Date(sunsetIsoForMidnight).getTime();
    const sunriseMs = new Date(tomorrowSunriseIso).getTime();
    if (Number.isFinite(sunsetMs) && Number.isFinite(sunriseMs) && sunriseMs > sunsetMs) {
      upcomingChatzotNight = new Date(sunsetMs + ((sunriseMs - sunsetMs) / 2)).toISOString();
    }
  }
  // Fallback only if the midpoint cannot be calculated.
  if (!upcomingChatzotNight) {
    upcomingChatzotNight = zmanimTomorrowData.times?.chatzotNight || zmanimData.times?.chatzotNight || "";
  }

  const zmanim = zmanKeys.map(key => {
    const iso = key === "chatzotNight" ? upcomingChatzotNight : (zmanimData.times?.[key] || "");
    return { key, label:labels[key], time:hhmmFromIso(iso), iso };
  });

  const upcomingEventCandidates = items
    .filter(item => {
      const title = String(item.title || "").trim();
      return (item.category === "holiday" || item.category === "roshchodesh")
        && String(item.date || "").slice(0,10) > today
        && !/Mevarchim|Molad/i.test(title)
        && !/^Erev\b/i.test(title)
        && !isExcludedObservanceTitle(title);
    })
    .map(item => {
      const iso = String(item.date || "").slice(0,10);
      return { title:String(item.title || ""), category:item.category, date:iso, text_date:humanDate(iso, {weekday:"short"}) };
    });

  for (const event of upcomingEventCandidates) {
    event.title = labelRoshChodesh(event.title, event.date);
  }

  const upcomingEvents = upcomingEventCandidates.slice(0, 10);

  const mevarchimNote = (isMevarchim || moladInfo)
    ? `Shabbat Mevarchim (${mevarchimTitle || "Blessing of the New Month"}) occurs ${wday === 6 ? "tomorrow" : "today"}`
    : "";

  // Build Musaf after all holiday/seasonal overrides. On Shemini Atzeret,
  // Tefillat Geshem is the second item and is followed by Mashiv Ha'Ruach.
  let musafElements = musafDisplay ? [musafDisplay, musafSeason, ...musafTenDays, hoshanotMusaf].filter(Boolean) : [];
  for (let i = musafElements.length - 1; i >= 0; i--) {
    if (/Morid Ha'?Tal|Mashiv HaRuach U'Morid HaGeshem|Mashiv Ha'?Ruach|Tefillat Geshem/i.test(String(musafElements[i]))) {
      musafElements.splice(i, 1);
    }
  }
  if (isSheminiAtzeretToday && musafDisplay) {
    musafElements.splice(1, 0, "Tefillat Geshem", "Mashiv Ha'Ruach");
  } else if (useMashivMusaf && musafDisplay) {
    musafElements.splice(1, 0, "Mashiv Ha'Ruach");
  }

  if (musafDisplay && hasAlHanissimShach) {
    const mashiv = musafElements.indexOf("Mashiv Ha'Ruach");
    musafElements.splice(mashiv >= 0 ? mashiv + 1 : 1, 0, "Al Ha'Nissim");
  }

  // On Rosh Chodesh in a Hebrew leap year, add the specified Musaf
  // phrase in Cheshvan through Adar II, including Shabbat Rosh Chodesh.
  // Derive the year from the Gregorian date rather than a possibly
  // localized/formatted Hebcal hdate string.
  const hebrewYearParts = new Intl.DateTimeFormat("en-u-ca-hebrew", {
    year: "numeric", timeZone: "UTC"
  }).formatToParts(new Date(`${today}T12:00:00Z`));
  const hebrewYear = Number(hebrewYearParts.find(part => part.type === "year")?.value || 0);
  const leapYear = hebrewYear > 0 && [0, 3, 6, 8, 11, 14, 17].includes(hebrewYear % 19);
  // On day I of a two-day Rosh Chodesh the Hebrew date is still day 30
  // of the *previous* month (e.g. 30 Tishrei = Rosh Chodesh Cheshvan).
  // Use the incoming month, not the outgoing month, for this Musaf rule.
  const roshChodeshMonth = hDay === 30
    ? new Intl.DateTimeFormat("en-u-ca-hebrew", {month: "long", timeZone: "UTC"})
        .format(new Date(`${tomorrow}T12:00:00Z`))
    : hMonth;
  const winterRoshChodesh = /^(?:Cheshvan|Heshvan|Kislev|Tevet|Shvat|Shevat|Adar\s+I|Adar\s+II)$/i.test(roshChodeshMonth);
  if (/^Rosh Chodesh(?: \+ Shabbat)?$/.test(musafDisplay) && leapYear && winterRoshChodesh) {
    const mashivIndex = musafElements.findIndex(x => /^Mashiv Ha'Ruach$/i.test(String(x)));
    if (mashivIndex >= 0) musafElements.splice(mashivIndex + 1, 0, "U'le'chaparat Pasha");
  }

  return {
    status:"ok",
    updated:{date:today,time:`${String(p.hour).padStart(2,"0")}:${String(p.minute).padStart(2,"0")}`,timezone:CONFIG.timezone,epoch:Date.now()},
    location:{name:CONFIG.name,latitude:CONFIG.latitude,longitude:CONFIG.longitude,timezone:CONFIG.timezone,countryCode:CONFIG.countryCode},
    calendar:{hebrew_date:hebrewDate,hebrew_date_current:hebrewDate,hebrew_date_next:tomorrowHebrewDate,parshah:parshahDisplay,is_holiday:isHoliday,holidays:holidaysToday,tachanun:tachanunDisplay,daf_yomi:dafYomi,shabbat_mevarchim:isMevarchim,mevarchim_title:mevarchimTitle,mevarchim_note:mevarchimNote,molad:moladInfo},
    tefillah:{nusach:"Ashkenaz",shacharit:shachElements,musaf:musafElements,mincha:minchaElements,neilah:neilahElements,kabbalat_shabbat:kabbalatShabbat,maariv:maarivElements},
    candle_lighting:candleLighting,
    zmanim:{ordered:zmanim,by_key:Object.fromEntries(zmanim.map(z=>[z.key,z.time]))},
    upcoming_events:upcomingEvents,
  };
}

function renderFacts(calendar) {
  const rows = [
    ["Parshah", calendar.parshah],
    ["Daf Yomi", calendar.daf_yomi],
    ["Holiday", calendar.is_holiday ? (calendar.holidays?.join(", ") || "Yes") : "—"],
  ];
  const dl = $("today-facts"); dl.replaceChildren();
  for (const [k,v] of rows) {
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd"); dd.textContent = v || "—";
    dl.append(dt,dd);
  }
  const note = $("calendar-note");
  const notes = [calendar.mevarchim_note, calendar.molad].filter(Boolean);
  note.hidden = !notes.length; note.textContent = notes.join(" · ");
}

function renderTefillah(t) {
  $("nusach-label").textContent = t.nusach ? `Nusach ${t.nusach}` : "";
  const grid = $("tefillah-grid"); grid.replaceChildren();
  for (const [name,items] of [["Shacharit",t.shacharit],["Musaf",t.musaf],["Mincha",t.mincha],["Neilah",t.neilah],["Kabbalat Shabbat",t.kabbalat_shabbat],["Ma'ariv",t.maariv]]) {
    if (!items?.length) continue;
    const card = document.createElement("article"); card.className="tefillah-card";
    const h3 = document.createElement("h3"); h3.textContent=name;
    const tags = document.createElement("div"); tags.className="tag-list";
    for (const value of items) {
      const span=document.createElement("span");
      const textValue = String(value);
      const isOmit = /^Omit(?:\s|:)/i.test(textValue);
      const isTorahOrMaftir = /^(?:Torah(?:\s|:)|Maftir(?:\s|:))/i.test(textValue);
      span.className = isOmit
        ? "tag tefillah-omit"
        : (isTorahOrMaftir ? "tag tefillah-torah" : "tag tefillah-standard");
      span.textContent=value; tags.append(span);
    }
    card.append(h3,tags); grid.append(card);
  }
}

function renderZmanim(data) {
  const list=$("zmanim-list"); list.replaceChildren();
  const z=data?.ordered || [];
  const now=Date.now();
  // Select the chronologically earliest future zman, independent of where
  // that zman appears in the visual list. This is essential for the final
  // Chatzot (Midnight) row and for Alot HaShachar after midnight.
  let next = -1;
  let nextMs = Infinity;
  z.forEach((item, i) => {
    if (!item.iso) return;
    const ms = new Date(item.iso).getTime();
    if (Number.isFinite(ms) && ms > now && ms < nextMs) {
      nextMs = ms;
      next = i;
    }
  });
  z.forEach((item,i)=>{
    const row=document.createElement("div");
    const sectionBreak = ["sunrise","sofZmanTfilla","plagHaMincha"].includes(item.key);
    row.className=`zman-row${i===next?" next":""}${sectionBreak?" accent-divider":""}`;
    const l=document.createElement("span"); l.className="zman-label"; l.textContent=item.label;
    const tm=document.createElement("span"); tm.className="zman-time"; tm.textContent=formatTime(item.iso);
    row.append(l,tm); list.append(row);
  });
}

function renderCandles(entries) {
  const list=$("candle-list"); list.replaceChildren();
  if (!entries?.length) { list.innerHTML='<div class="empty-state">No upcoming candle-lighting events found.</div>'; return; }
  const today = currentGregorianIso();
  for (const e of entries) {
    const a=document.createElement("article");
    a.className=`stack-item${e.date === today ? " today" : ""}`;
    const title=document.createElement("div"); title.className="stack-item-title"; title.textContent=`${e.day} · ${e.text_date}`;
    const meta=document.createElement("div"); meta.className="stack-item-meta";
    const hasEarliest = !!e.earliest_plag_iso && !Number.isNaN(new Date(e.earliest_plag_iso).getTime());
    const latestIso = e.type === "not_before" ? e.not_before_iso : e.latest_iso;
    const hasLatest = !!latestIso && !Number.isNaN(new Date(latestIso).getTime());
    if (hasEarliest && hasLatest) {
      meta.textContent = `Earliest (Plag): ${formatTime(e.earliest_plag_iso)} · Latest: ${formatTime(latestIso)}`;
    } else if (hasLatest) {
      meta.textContent = `After: ${formatTime(latestIso)}`;
    } else if (hasEarliest) {
      meta.textContent = `Before: ${formatTime(e.earliest_plag_iso)}`;
    } else {
      meta.textContent = "Time unavailable";
    }
    a.append(title,meta); list.append(a);
  }
}

function renderEvents(entries) {
  const list=$("event-list"); list.replaceChildren();
  if (!entries?.length) { list.innerHTML='<div class="empty-state">No upcoming events found.</div>'; return; }
  for (const e of entries) {
    const a=document.createElement("article"); a.className="event-item";
    const title=document.createElement("div"); title.className="event-title"; title.textContent=e.title;
    const date=document.createElement("div"); date.className="event-date"; date.textContent=e.text_date;
    a.append(title,date); list.append(a);
  }
}

function hebrewDateParts(data) {
  const current = data?.calendar?.hebrew_date_current || data?.calendar?.hebrew_date || "Hebrew Date Unavailable";
  const next = data?.calendar?.hebrew_date_next || "";
  const ordered = data?.zmanim?.ordered || [];
  const sunsetIso = ordered.find(z => z.key === "sunset")?.iso;
  const tzeitIso = ordered.find(z => z.key === "tzeit42min")?.iso;
  const sunset = sunsetIso ? new Date(sunsetIso) : null;
  const tzeit = tzeitIso ? new Date(tzeitIso) : null;
  return {current, next, sunset, tzeit};
}

function setHebrewDateHeading(data, mode = "auto") {
  const {current, next, sunset, tzeit} = hebrewDateParts(data);
  if (!next || !sunset || !tzeit || Number.isNaN(sunset.getTime()) || Number.isNaN(tzeit.getTime())) {
    $("hebrew-date").textContent = current;
    return;
  }

  if (mode === "dual") {
    $("hebrew-date").textContent = `${current} / ${next}`;
    return;
  }

  const now = Date.now();
  if (now >= tzeit.getTime()) {
    $("hebrew-date").textContent = next;
  } else if (now >= sunset.getTime()) {
    $("hebrew-date").textContent = `${current} / ${next}`;
  } else {
    $("hebrew-date").textContent = current;
  }
}

function scheduleHebrewDateBoundary(data) {
  if (hebrewDateBoundaryTimer) clearTimeout(hebrewDateBoundaryTimer);
  hebrewDateBoundaryTimer = null;

  const {next, sunset, tzeit} = hebrewDateParts(data);
  if (!next || !sunset || !tzeit || Number.isNaN(sunset.getTime()) || Number.isNaN(tzeit.getTime())) return;

  const now = Date.now();
  // Before Shkiah, schedule exactly one local display change. No API call is made.
  if (now < sunset.getTime()) {
    hebrewDateBoundaryTimer = setTimeout(() => {
      if (lastData) setHebrewDateHeading(lastData, "dual");
    }, Math.max(0, sunset.getTime() - now));
  }
  // At Tzeit we deliberately do not change the date locally. The scheduled API
  // refresh handles the transition so date-dependent dashboard data changes together.
}

function renderDashboard(data) {
  lastData=data;
  setHebrewDateHeading(data);
  scheduleHebrewDateBoundary(data);
  // Gregorian date always follows the selected location's timezone.
  renderGregorianDateNow();
  scheduleGregorianMidnightBoundary();
  $("location-label").textContent=`${CONFIG.name} · ${CONFIG.timezone}`;
  renderFacts(data.calendar); renderTefillah(data.tefillah); renderZmanim(data.zmanim); renderCandles(data.candle_lighting); renderEvents(data.upcoming_events);
  $("error-banner").hidden=true;
  $("status-dot").className="status-dot ok";
  $("update-status").textContent=`Data updated ${formatTime(new Date(data.updated.epoch))}`;
}

function nextRefreshDate(data) {
  const now=Date.now();
  const future=(data.zmanim?.ordered || [])
    // Shkiah is handled locally by scheduleHebrewDateBoundary(); do not call Hebcal just for it.
    .filter(z => z.key !== "sunset")
    .map(z => z.iso ? new Date(z.iso).getTime() : NaN)
    .filter(ms => Number.isFinite(ms) && ms > now)
    .sort((a,b)=>a-b);

  // Compute next civil midnight in the configured timezone as a fallback.
  const today=ymd(datePartsInZone(new Date(now)));
  let midnight=now + 24*3600000;
  for (let t=now+60000; t<=now+26*3600000; t+=60000) {
    if (ymd(datePartsInZone(new Date(t))) !== today) { midnight=t; break; }
  }
  // Prefer the next actual zman. Civil midnight is only a fallback if no
  // usable future zman was returned. This avoids an unnecessary API call at
  // 00:00 while still allowing the next Chatzot and then Alot to drive refreshes.
  return new Date(future[0] ?? midnight);
}

function scheduleNextRefresh(data) {
  if (refreshTimer) clearTimeout(refreshTimer);
  const target=nextRefreshDate(data);
  const delay=Math.max(5000, target.getTime()-Date.now()+CONFIG.refreshCushionMs);
  refreshTimer=setTimeout(refreshDashboard, delay);
  nextRefreshTarget = target;
  $("next-refresh").textContent=`Next Hebcal API refresh: ${formatTime(target)}`;
}


let locationSearchTimer = null;
let locationSearchController = null;

function formatLocationName(result) {
  const parts = [result.name, result.admin1, result.country].filter(Boolean);
  return [...new Set(parts)].join(", ");
}

function setLocationSearchMessage(message, isError = false) {
  const box = $("location-results");
  box.replaceChildren();
  const div = document.createElement("div");
  div.className = isError ? "location-search-message error" : "location-search-message";
  div.textContent = message;
  box.append(div);
}

async function searchLocations(query) {
  const q = String(query || "").trim();
  if (q.length < 2) {
    setLocationSearchMessage("Type at least 2 characters to search for a city or postal code.");
    return;
  }

  if (locationSearchController) locationSearchController.abort();
  locationSearchController = new AbortController();
  setLocationSearchMessage("Searching…");

  try {
    const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
    url.searchParams.set("name", q);
    url.searchParams.set("count", "12");
    url.searchParams.set("language", "en");
    url.searchParams.set("format", "json");

    const response = await fetch(url, { signal: locationSearchController.signal, cache: "no-store" });
    if (!response.ok) throw new Error(`Location search failed (${response.status})`);
    const payload = await response.json();
    const results = (payload.results || []).filter(r =>
      Number.isFinite(Number(r.latitude)) && Number.isFinite(Number(r.longitude)) && r.timezone
    );

    const box = $("location-results");
    box.replaceChildren();
    if (!results.length) {
      setLocationSearchMessage("No matching locations found.");
      return;
    }

    for (const result of results) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "location-result";

      const primary = document.createElement("span");
      primary.className = "location-result-name";
      primary.textContent = formatLocationName(result);

      const secondary = document.createElement("span");
      secondary.className = "location-result-meta";
      secondary.textContent = result.timezone;

      button.append(primary, secondary);
      button.addEventListener("click", () => selectLocation(result));
      box.append(button);
    }
  } catch (error) {
    if (error.name === "AbortError") return;
    console.error(error);
    setLocationSearchMessage("Unable to search locations. Check the Internet connection and try again.", true);
  }
}

function selectLocation(result) {
  const selected = {
    name: formatLocationName(result),
    latitude: Number(result.latitude),
    longitude: Number(result.longitude),
    timezone: String(result.timezone),
    countryCode: String(result.country_code || "").toUpperCase(),
  };

  Object.assign(CONFIG, selected);
  localStorage.setItem(LOCATION_STORAGE_KEY, JSON.stringify(selected));

  $("location-label").textContent = `${CONFIG.name} · ${CONFIG.timezone}`;
  $("location-dialog").close();
  $("location-search").value = "";
  $("location-results").replaceChildren();

  if (refreshTimer) clearTimeout(refreshTimer);
  if (hebrewDateBoundaryTimer) clearTimeout(hebrewDateBoundaryTimer);
  if (gregorianMidnightTimer) clearTimeout(gregorianMidnightTimer);
  lastData = null;
  // Change the visible clock/date immediately using the NEW location's timezone,
  // before waiting for any network response.
  updateClock();
  scheduleGregorianMidnightBoundary();
  refreshDashboard();
}

function openLocationDialog() {
  $("current-location").textContent = `${CONFIG.name} · ${CONFIG.timezone}`;
  const dialog = $("location-dialog");
  if (!dialog.open) dialog.showModal();
  setLocationSearchMessage("Search by city name or postal code.");
  setTimeout(() => $("location-search").focus(), 0);
}

function setupLocationControls() {
  $("change-location").addEventListener("click", openLocationDialog);
  $("location-cancel").addEventListener("click", () => $("location-dialog").close());
  $("location-search").addEventListener("input", (event) => {
    clearTimeout(locationSearchTimer);
    const q = event.target.value;
    locationSearchTimer = setTimeout(() => searchLocations(q), 300);
  });
  $("location-search").addEventListener("keydown", (event) => {
    if (event.key === "Escape") $("location-dialog").close();
  });
}

function setupTimeFormatControl() {
  const select = $("time-format");
  if (!select) return;
  select.value = timeFormat;
  select.addEventListener("change", () => {
    timeFormat = select.value === "12" ? "12" : "24";
    localStorage.setItem(TIME_FORMAT_STORAGE_KEY, timeFormat);
    renderTimeFormatDependentFields();
  });
}

async function refreshDashboard() {
  if (refreshTimer) clearTimeout(refreshTimer);
  $("status-dot").className="status-dot";
  $("update-status").textContent="Updating from Hebcal…";
  try {
    const data=await calculateDashboard();
    renderDashboard(data); scheduleNextRefresh(data);
  } catch (err) {
    console.error(err);
    $("status-dot").className="status-dot bad";
    $("update-status").textContent="Hebcal update failed; retrying in 1 minute";
    const banner=$("error-banner"); banner.hidden=false; banner.textContent=`Unable to update: ${err.message}`;
    refreshTimer=setTimeout(refreshDashboard,CONFIG.retryAfterErrorMs);
  }
}

function updateClock() {
  const now=new Date();
  $("live-clock").textContent=formatTime(now, {seconds:true});
  if (lastData) {
    renderZmanim(lastData.zmanim);
  }
}

window.addEventListener("load",()=>{
  setupLocationControls();
  setupTimeFormatControl();
  $("location-label").textContent=`${CONFIG.name} · ${CONFIG.timezone}`;
  updateClock();
  scheduleGregorianMidnightBoundary();
  setInterval(updateClock,1000);
  refreshDashboard();
});
