#!/usr/bin/env node
// Looks at the live site the way a visitor would. If the listings are blank or
// broken, has GitHub Pages publish main again, and opens an issue if that
// doesn't fix it. The issue closes itself once the site is back.
// Needs GH_TOKEN, GITHUB_REPOSITORY and GITHUB_REPOSITORY_OWNER, all provided
// by GitHub Actions. Runs without `npm ci`, so it can't use any packages.
const { execFileSync } = require('child_process');
const { syncIssue } = require('./update-issues');

const SITE = 'https://damovies.cool';
const wait = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));

// What's wrong with the published files, or null if they're fine
function findProblem(page, listings) {
  if (!page.includes('data/sessions.json')) return 'the page is blank or incomplete';
  if (!listings.trim()) return 'the listings file is blank';
  let data;
  try { data = JSON.parse(listings); } catch { return 'the listings file is damaged'; }
  const hasFilms = data?.days?.some?.(d => d.cinemas?.some(c => c.sessions?.length));
  return hasFilms ? null : 'the listings file has no films in it';
}

async function download(file) {
  // A new address each time, so this never sees an old copy
  const response = await fetch(`${SITE}/${file}?check=${Date.now()}`, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`the site answered with error ${response.status}`);
  return response.text();
}

async function lookAtSite() {
  try {
    return findProblem(await download(''), await download('data/sessions.json'));
  } catch (error) {
    return error.message;
  }
}

function republish() {
  execFileSync('gh', ['api', '-X', 'POST', `repos/${process.env.GITHUB_REPOSITORY}/pages/builds`], { stdio: 'inherit' });
}

// Looks up to `times` times, stopping as soon as the site is fine
async function lookUntilFine(look, times, pause) {
  let problem = await look();
  for (let i = 1; problem && i < times; i++) {
    await pause(20);
    problem = await look();
  }
  return problem;
}

// Returns the problem that's left, or null once the site is fine
async function checkSite({ look = lookAtSite, publish = republish, pause = wait, log = console.log } = {}) {
  let problem = await lookUntilFine(look, 3, pause); // it may only be a blip
  if (!problem) {
    log('The live site is fine.');
    return null;
  }
  log(`Problem: ${problem}. Publishing the site again.`);
  try {
    publish();
  } catch (error) {
    log(`GitHub refused to publish: ${error.message}`); // still needs an alert
  }
  problem = await lookUntilFine(look, 16, pause); // about five minutes
  log(problem ? `Still broken: ${problem}.` : 'Fixed.');
  return problem;
}

function alertBody(problem) {
  if (!problem) return null;
  return [
    `damovies.cool isn't working: ${problem}.`,
    '',
    'Publishing it again didn\'t help. It will keep being checked and published again about every hour, and this issue closes itself once the site is back.',
    '',
    'To look into it sooner, ask Claude Code "why is the site down?", or see whether GitHub has a problem at https://www.githubstatus.com.'
  ].join('\n');
}

module.exports = { findProblem, checkSite, alertBody };

if (require.main === module) {
  checkSite().then(problem => syncIssue(
    'site-down', 'The site is down', alertBody(problem), 'The site is working again.',
    '--assignee', process.env.GITHUB_REPOSITORY_OWNER // so it reaches their inbox
  ));
}
