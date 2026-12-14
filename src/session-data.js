// Pure helpers for shaping scraped sessions. No network, no file access.

const { isSameTitle } = require('./title-pipeline');

const REFRESH_AFTER_DAYS = 14; // keeps ratings, posters and trailers current
const FORGET_AFTER_DAYS = 90;

function minutesSinceMidnight(time) {
  const m = /^(\d{1,2}):(\d{2})(am|pm)$/.exec(time);
  return m ? (Number(m[1]) % 12 + (m[3] === 'pm' ? 12 : 0)) * 60 + Number(m[2]) : Infinity;
}

const uniqueTimes = times =>
  [...new Set(times)].sort((a, b) => minutesSinceMidnight(a) - minutesSinceMidnight(b));

// Combine listings for the same film in the same format; a 70mm session stays
// separate from the standard one.
function mergeSessions(sessions) {
  const merged = [];
  for (const session of sessions) {
    const tagKey = [...(session.tags || [])].sort().join('|');
    const match = merged.find(s =>
      isSameTitle(s.title, session.title) && [...(s.tags || [])].sort().join('|') === tagKey);
    if (match) match.times.push(...session.times);
    else merged.push({ ...session, times: [...session.times] });
  }
  for (const s of merged) s.times = uniqueTimes(s.times);
  return merged;
}

// When a cinema errored for a day, or returned nothing all week, reuse what we
// last had for those dates and mark it so the page can say so.
function applyFallback(days, previous) {
  const broken = new Set(
    (days[0]?.cinemas || []).map(c => c.cinema).filter(name =>
      days.every(d => !d.cinemas.find(c => c.cinema === name)?.sessions.length)));

  for (const day of days) {
    const before = previous?.days?.find(d => d.dateKey === day.dateKey);
    for (const cinema of day.cinemas) {
      const failed = cinema.failed || broken.has(cinema.cinema);
      delete cinema.failed;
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
