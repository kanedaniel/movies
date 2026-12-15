#!/usr/bin/env node
// Whether a scheduled run has anything to do. Skips if a run just finished, so
// the cinemas aren't visited needlessly, but tries again if any of them failed.
// Also skips if it's afternoon in Melbourne — a delayed job arriving late in the
// day would show a nearly-empty listing, which is worse than showing yesterday's.
// Runs before `npm ci`, so it can't use any packages.
function needsScrape(data, now = Date.now()) {
  const hasFailure = data?.days?.some(d => d.cinemas.some(c => c.staleSince || c.unavailable));
  if (hasFailure) return true; // always retry cinema failures, regardless of time

  const melbourneHour = parseInt(
    new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', hour: 'numeric', hour12: false }).format(now)
  );
  if (melbourneHour >= 10) return false; // too late — skip until tomorrow's morning run

  const age = now - Date.parse(data?.generatedAt);
  return !(age < 3 * 60 * 60 * 1000); // also true when there's no date to go by
}

module.exports = { needsScrape };

if (require.main === module) console.log(needsScrape(require('../data/sessions.json')));
