#!/usr/bin/env node
// Keeps two GitHub issues up to date after each scrape:
//   1. titles the film matcher wasn't sure about, with one-tap fixes
//   2. cinemas whose scraper has stopped returning anything
// Each opens when there is something to report and closes when there isn't.
// Needs GH_TOKEN and GITHUB_REPOSITORY, both provided by GitHub Actions.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// Up to five runs a day while a cinema is failing, so this is about a day and
// a half of nothing.
const FAILED_RUNS_BEFORE_ALERT = 7;

const read = file => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', file), 'utf8'));
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' });
const escapeMd = s => String(s ?? '').replace(/([\\`*_[\]<>|@#])/g, '\\$1');

function fixLink(listing, film = '') {
  const params = new URLSearchParams({ template: 'wrong-film.yml', title: `Wrong film: ${listing}`, listing, film });
  return `https://github.com/${process.env.GITHUB_REPOSITORY}/issues/new?${params}`;
}

// The cinema's own page for a listing, when there is one
function listingLink(url) {
  if (!/^https?:\/\/\S+$/.test(url || '')) return '';
  return ` · [See the listing](${url.replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
}

function reviewBody({ items }) {
  if (!items.length) return null;
  const lines = [
    'The film matcher wasn\'t sure about these. Tap **Use this** next to the right film, then **Create**. The site updates itself.',
    '',
    'Nothing here is urgent: a listing with no confident match just shows without a poster.',
    ''
  ];
  for (const item of items.slice(0, 40)) {
    const title = item.canonicalTitle;
    lines.push(`- **${escapeMd(title)}** (${escapeMd(item.cinema)}${item.scrapedTitle !== title ? `, listed as "${escapeMd(item.scrapedTitle)}"` : ''})${listingLink(item.listingUrl)}`);
    if (item.category === 'unknown-prefix') {
      lines.push(`  - New festival code: ${escapeMd(item.prefix)}. ${escapeMd(item.suggestedFix)}`);
      continue;
    }
    for (const c of item.topCandidates || []) {
      lines.push(`  - [${escapeMd(c.title)} (${c.year || '?'})](${c.url}) · [Use this](${fixLink(title, c.url)})`);
    }
    lines.push(`  - [Something else](${fixLink(title)}) · [Not a film](${fixLink(title, 'Not a film')})`);
  }
  if (items.length > 40) lines.push('', `…and ${items.length - 40} more.`);
  return lines.join('\n');
}

function healthBody({ cinemas }) {
  const broken = Object.entries(cinemas).filter(([, c]) => c.failedRuns >= FAILED_RUNS_BEFORE_ALERT);
  if (!broken.length) return null;
  return [
    'These cinemas have returned no sessions for several runs in a row. Their website has probably changed, so the scraper needs updating. Ask Claude Code to "fix the scraper for" the cinema named here.',
    '',
    ...broken.map(([name, c]) => `- **${escapeMd(name)}**: last worked ${c.lastOk ? c.lastOk.slice(0, 10) : 'before tracking began'}`)
  ].join('\n');
}

function syncIssue(label, title, body, closing, ...whenOpening) {
  gh('label', 'create', label, '--force', '--color', 'FBCA04');
  const [existing] = JSON.parse(gh('issue', 'list', '--label', label, '--state', 'open', '--limit', '1', '--json', 'number'));
  if (!body) {
    if (existing) gh('issue', 'close', String(existing.number), '--comment', closing);
  } else if (existing) {
    gh('issue', 'edit', String(existing.number), '--title', title, '--body', body);
  } else {
    gh('issue', 'create', '--label', label, '--title', title, '--body', body, ...whenOpening);
  }
}

module.exports = { reviewBody, healthBody, syncIssue };

if (require.main === module) {
  syncIssue('needs-review', 'Films to check', reviewBody(read('needs-review.json')), 'Nothing left to check.');
  syncIssue('scraper-broken', 'A cinema scraper has stopped working', healthBody(read('scraper-health.json')), 'All cinemas are working again.');
}
