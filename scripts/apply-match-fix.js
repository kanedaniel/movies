#!/usr/bin/env node
// Turns a "Wrong film?" GitHub issue into an entry in data/tmdb-overrides.json.
// Reads the issue text from ISSUE_BODY. See .github/workflows/fix-match.yml.

const fs = require('fs');
const path = require('path');
const { isSameTitle } = require('../src/title-pipeline');

const OVERRIDES_PATH = path.join(__dirname, '..', 'data', 'tmdb-overrides.json');

function field(body, heading) {
  const m = body.replace(/\r/g, '').match(new RegExp(`### ${heading}\\n+([^\\n]+)`));
  return m ? m[1].trim() : '';
}

function parseIssue(body) {
  const listing = field(body, 'Listing');
  const answer = field(body, 'Correct film');
  if (!listing || listing === '_No response_') throw new Error('No listing title found.');
  if (/^not a film$/i.test(answer)) return { listing, fix: false };
  const link = answer.match(/themoviedb\.org\/(movie|tv)\/(\d+)/);
  if (!link) throw new Error('That isn\'t a TMDB link. It should look like https://www.themoviedb.org/movie/12345');
  const id = Number(link[2]);
  return { listing, fix: link[1] === 'tv' ? { id, type: 'tv' } : id };
}

function applyFix(overrides, { listing, fix }) {
  const kept = Object.entries(overrides).filter(([key]) => !isSameTitle(key, listing));
  return { ...Object.fromEntries(kept), [listing]: fix };
}

module.exports = { parseIssue, applyFix };

if (require.main === module) {
  try {
    const request = parseIssue(process.env.ISSUE_BODY || '');
    const overrides = JSON.parse(fs.readFileSync(OVERRIDES_PATH, 'utf8'));
    fs.writeFileSync(OVERRIDES_PATH, JSON.stringify(applyFix(overrides, request), null, 2) + '\n');
    console.log('Saved.');
  } catch (e) {
    console.log(e.message);
    process.exit(1);
  }
}
