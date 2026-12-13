#!/usr/bin/env node
// Whether a scheduled run has anything to do. Skips if a run just finished, so
// the cinemas aren't visited needlessly, but tries again if any of them failed.
// Runs before `npm ci`, so it can't use any packages.
function needsScrape(data, now = Date.now()) {
  const age = now - Date.parse(data?.generatedAt);
  if (!(age < 3 * 60 * 60 * 1000)) return true; // also when there's no date to go by
  return data.days.some(d => d.cinemas.some(c => c.staleSince || c.unavailable));
}

module.exports = { needsScrape };

if (require.main === module) console.log(needsScrape(require('../data/sessions.json')));
