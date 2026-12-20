// Pure helpers for shaping scraped sessions. No network, no file access.

const { isSameTitle } = require('./title-pipeline');

const REFRESH_AFTER_DAYS = 14; // keeps ratings, posters and trailers current
const FORGET_AFTER_DAYS = 90;

function minutesSinceMidnight(time) {
  const m = /^(\d{1,2}):(\d{2})(am|pm)/.exec(time); // no $ — allows trailing "(Bubs)" etc.
  return m ? (Number(m[1]) % 12 + (m[3] === 'pm' ? 12 : 0)) * 60 + Number(m[2]) : Infinity;
}

const uniqueTimes = times =>
  [...new Set(times)].sort((a, b) => minutesSinceMidnight(a) - minutesSinceMidnight(b));

// Combine listings for the same film in the same format; a 70mm session stays
// separate from the standard one.
// Tags that describe the projection format keep sessions with the same title
// distinct (a 70mm and a standard screening are different things to choose between).
// Experience/accessibility tags (Bubs session, etc.) don't — same film, same screen,
// just a baby-friendly environment. Those merge into one listing, with the label
// moved from the card into the specific time slot ("11:00am (Bubs)") so it's clear
// that only that one screening is affected.
const FORMAT_TAGS = new Set(['70mm', '35mm', 'imax', '4k', 'dolby', 'atmos', 'hfr']);
const formatKey = s => [...(s.tags || [])].filter(t => FORMAT_TAGS.has(t.toLowerCase().replace(/[^a-z0-9]/g, ''))).sort().join('|');
const expTags = s => (s.tags || []).filter(t => !FORMAT_TAGS.has(t.toLowerCase().replace(/[^a-z0-9]/g, '')));
const expKey = s => expTags(s).sort().join('|');
const tagLabel = tags => tags.map(t => t.replace(/ session$/i, '')).join(', ');
const annotateTimes = (times, tags) => times.map(t => `${t} (${tagLabel(tags)})`);

function mergeSessions(sessions) {
  const merged = [];
  for (const session of sessions) {
    const match = merged.find(s => isSameTitle(s.title, session.title) && formatKey(s) === formatKey(session));
    if (match) {
      const mExp = expTags(match), sExp = expTags(session);
      if (expKey(match) === expKey(session)) {
        match.times.push(...session.times);
      } else if (mExp.length && !sExp.length) {
        // Existing entry has the experience tag — move it into its times, then add incoming times plain
        match.times = [...annotateTimes(match.times, mExp), ...session.times];
        match.tags = match.tags.filter(t => FORMAT_TAGS.has(t.toLowerCase().replace(/[^a-z0-9]/g, '')));
      } else {
        // Incoming has the experience tag — annotate its times, leave existing times plain
        match.times.push(...annotateTimes(session.times, sExp));
      }
    } else {
      merged.push({ ...session, times: [...session.times], tags: [...(session.tags || [])] });
    }
  }
  for (const s of merged) s.times = uniqueTimes(s.times);
  return merged;
}

// When a cinema errored for a day, or returned nothing all week, reuse what we
// last had for those dates and mark it so the page can say so. A scraper that
// checked its source and found it genuinely empty (a summer break) sets
// `confirmedEmpty`, so a quiet week isn't mistaken for a broken scraper.
function applyFallback(days, previous) {
  const broken = new Set(
    (days[0]?.cinemas || []).map(c => c.cinema).filter(name =>
      days.every(d => {
        const c = d.cinemas.find(c => c.cinema === name);
        return !c?.sessions.length && !c?.confirmedEmpty;
      })));

  for (const day of days) {
    const before = previous?.days?.find(d => d.dateKey === day.dateKey);
    for (const cinema of day.cinemas) {
      const failed = cinema.failed || broken.has(cinema.cinema);
      delete cinema.failed;
      delete cinema.confirmedEmpty;
      if (!failed) continue;
      const old = before?.cinemas.find(c => c.cinema === cinema.cinema);
      if (old?.sessions.length) {
        cinema.sessions = old.sessions;
        cinema.staleSince = old.staleSince || previous.generatedAt;
      } else {
        cinema.unavailable = true;
      }
    }
  }
  return broken;
}

// Counts the runs in a row where a cinema failed for any day, not only for the
// whole week. Takes the days after applyFallback has marked what failed. `lookups`
// is how many film lookups worked and failed; none at all says nothing either way.
function updateHealth(health, cinemaNames, days, now, lookups = { ok: 0, failed: 0 }) {
  const count = (prev, failed) => failed
    ? { lastOk: prev?.lastOk || null, failedRuns: (prev?.failedRuns || 0) + 1 }
    : { lastOk: now, failedRuns: 0 };

  const cinemas = {};
  for (const name of cinemaNames) {
    const failedDays = days.filter(d =>
      d.cinemas.some(c => c.cinema === name && (c.staleSince || c.unavailable))).length;
    cinemas[name] = count(health?.cinemas?.[name], failedDays > 0);
    if (failedDays) cinemas[name].failedDays = `${failedDays} of ${days.length}`;
  }
  const filmDetails = lookups.ok + lookups.failed
    ? count(health?.filmDetails, lookups.failed > lookups.ok)
    : health?.filmDetails || { lastOk: null, failedRuns: 0 };
  return { checkedAt: now, cinemas, filmDetails };
}

// Splits saved film details into those recent enough to use as they are, and
// older ones to look up again but fall back on if that fails.
function sortSavedFilms(saved, now = Date.now()) {
  const fresh = new Map(), old = new Map();
  for (const [key, film] of Object.entries(saved)) {
    const ageDays = (now - new Date(film.fetchedAt)) / 86400000;
    if (!film.tmdbId || !(ageDays < FORGET_AFTER_DAYS)) continue;
    (ageDays < REFRESH_AFTER_DAYS ? fresh : old).set(key, film);
  }
  return { fresh, old };
}

// Look up a manual fix. Case and punctuation don't matter, and "Crash (1996)"
// beats "Crash" when the cinema gave a year. `false` means "not a film".
function findOverride(overrides, title, { rawTitle = '', year = null } = {}) {
  const names = [year && `${title} (${year})`, title, rawTitle].filter(Boolean);
  for (const name of names) {
    for (const [key, value] of Object.entries(overrides)) {
      if (key !== '_comment' && isSameTitle(key, name)) return value;
    }
  }
  return undefined;
}

module.exports = { mergeSessions, applyFallback, updateHealth, sortSavedFilms, findOverride };
