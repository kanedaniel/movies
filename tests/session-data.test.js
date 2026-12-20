const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeSessions, applyFallback, updateHealth, sortSavedFilms, findOverride } = require('../src/session-data');
const { parseIssue, applyFix } = require('../scripts/apply-match-fix');
const { needsScrape } = require('../scripts/needs-scrape');

const { reviewBody, healthBody, detailsBody } = require('../scripts/update-issues');

const film = (title, times, tags = []) => ({ title, times, tags });
const day = (dateKey, ...cinemas) => ({ dateKey, cinemas });

test('same film and format merges, with times de-duplicated and in order', () => {
  const out = mergeSessions([
    film('Focker In-Law', ['9:45pm', '9:45pm']), film('Focker-in-Law', ['12:15pm', '10:00am', '12:01am'])
  ]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].times, ['12:01am', '10:00am', '12:15pm', '9:45pm']);
});

test('a 70mm session stays separate from the standard one', () => {
  assert.equal(mergeSessions([film('The Odyssey', ['1:00pm']), film('The Odyssey', ['7:00pm'], ['70mm'])]).length, 2);
});

test('a bubs session merges with the standard one, label moves into the time slot', () => {
  const out = mergeSessions([film('The Fox', ['6:25pm']), film('The Fox', ['11:00am'], ['Bubs session'])]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].times, ['11:00am (Bubs)', '6:25pm']);
  assert.deepEqual(out[0].tags, []);
});

test('bubs label moves into times whichever order the sessions arrive', () => {
  const out = mergeSessions([film('The Fox', ['11:00am'], ['Bubs session']), film('The Fox', ['6:25pm'])]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].times, ['11:00am (Bubs)', '6:25pm']);
  assert.deepEqual(out[0].tags, []);
});

test('a failed cinema keeps its last good sessions and says when they are from', () => {
  const previous = { generatedAt: 'yesterday', days: [day('d1', { cinema: 'A', sessions: [film('X', ['1:00pm'])] })] };
  const days = [
    day('d1', { cinema: 'A', sessions: [], failed: true }, { cinema: 'B', sessions: [film('Y', ['1:00pm'])] }),
    day('d2', { cinema: 'A', sessions: [film('Z', ['1:00pm'])] }, { cinema: 'B', sessions: [] })
  ];
  const broken = applyFallback(days, previous);
  assert.equal(broken.size, 0, 'one bad day is not a broken cinema');
  assert.equal(days[0].cinemas[0].sessions[0].title, 'X');
  assert.equal(days[0].cinemas[0].staleSince, 'yesterday');
  assert.equal(days[1].cinemas[1].staleSince, undefined, 'a quiet day is not a failure');
});

test('a cinema with nothing all week counts as broken', () => {
  const broken = applyFallback([day('d1', { cinema: 'A', sessions: [] }), day('d2', { cinema: 'A', sessions: [] })], null);
  assert.ok(broken.has('A'));
});

test('a week the scraper confirmed is empty is a break in the programme, not a broken cinema', () => {
  const quiet = { cinema: 'A', sessions: [], confirmedEmpty: true };
  const days = [day('d1', { ...quiet }), day('d2', { ...quiet })];
  assert.equal(applyFallback(days, null).size, 0);
  assert.equal(days[0].cinemas[0].unavailable, undefined);
  assert.equal(days[0].cinemas[0].confirmedEmpty, undefined, 'not saved to the site data');
});

test('health counts runs where any day failed, and resets once every day works', () => {
  const good = { cinema: 'A', sessions: [film('X', ['1:00pm'])] };
  const quiet = { cinema: 'A', sessions: [] };
  const failed = { cinema: 'A', sessions: [], unavailable: true };
  const old = { ...good, staleSince: 'yesterday' };

  let h = updateHealth(null, ['A'], [day('d1', failed), day('d2', old), day('d3', good)], '2026-12-14');
  assert.deepEqual(h.cinemas.A, { lastOk: null, failedRuns: 1, failedDays: '2 of 3' });
  for (let i = 0; i < 6; i++) h = updateHealth(h, ['A'], [day('d1', failed), day('d2', good)], '2026-12-14');
  assert.equal(h.cinemas.A.failedRuns, 7);
  assert.match(healthBody(h), /\*\*A\*\*: 1 of 2 days failing/);

  h = updateHealth(h, ['A'], [day('d1', quiet), day('d2', good)], '2026-12-15');
  assert.deepEqual(h.cinemas.A, { lastOk: '2026-12-15', failedRuns: 0 });
  assert.equal(healthBody(h), null);
});

test('film details failing three runs in a row raises an alert', () => {
  const run = (h, ok, failed) => updateHealth(h, [], [], '2026-12-14', { ok, failed });
  let h = run(null, 10, 1);
  assert.equal(h.filmDetails.failedRuns, 0, 'the odd failure is normal');
  h = run(run(h, 0, 4), 0, 4);
  h = run(h, 0, 0);
  assert.equal(h.filmDetails.failedRuns, 2, 'nothing to look up says nothing either way');
  assert.equal(detailsBody(h), null);
  h = run(h, 0, 4);
  assert.match(detailsBody(h), /last worked 2026-12-14/);
  assert.equal(detailsBody(run(h, 3, 0)), null);
  assert.equal(detailsBody({}), null, 'before this was tracked');
});

test('saved film details are kept as a fallback after they are due for a refresh', () => {
  const now = Date.parse('2026-12-14');
  const { fresh, old } = sortSavedFilms({
    new: { tmdbId: 1, fetchedAt: '2026-12-10' }, due: { tmdbId: 2, fetchedAt: '2026-11-20' },
    ancient: { tmdbId: 3, fetchedAt: '2026-06-01' }, undated: { tmdbId: 4 }, nothing: { tmdbId: null, fetchedAt: '2026-12-10' }
  }, now);
  assert.deepEqual([[...fresh.keys()], [...old.keys()]], [['new'], ['due']]);
});

test('a scheduled run skips fresh sessions, unless a cinema failed', () => {
  const now = Date.parse('2026-12-14T20:00:00Z'); // 7am AEDT — morning
  const saved = (generatedAt, cinema) => ({ generatedAt, days: [day('d1', { cinema: 'A', sessions: [], ...cinema })] });
  assert.equal(needsScrape(saved('2026-12-14T18:30:00Z'), now), false);
  assert.equal(needsScrape(saved('2026-12-14T16:00:00Z'), now), true, 'old');
  assert.equal(needsScrape(saved('2026-12-14T18:30:00Z', { staleSince: 'yesterday' }), now), true, 'showing old times');
  assert.equal(needsScrape(saved('2026-12-14T18:30:00Z', { unavailable: true }), now), true, 'showing nothing');
  assert.equal(needsScrape(null, now), true, 'nothing saved');
});

test('a delayed job arriving in the afternoon skips to avoid a half-empty listing', () => {
  const afternoon = Date.parse('2026-12-15T00:00:00Z'); // 11am AEDT — too late
  const saved = (generatedAt, cinema) => ({ generatedAt, days: [day('d1', { cinema: 'A', sessions: [], ...cinema })] });
  assert.equal(needsScrape(saved('2026-12-14T18:30:00Z'), afternoon), false, 'stale but afternoon — skip');
  assert.equal(needsScrape(null, afternoon), false, 'nothing saved but afternoon — skip');
  assert.equal(needsScrape(saved('2026-12-14T18:30:00Z', { unavailable: true }), afternoon), true, 'cinema failed — retry even in afternoon');
  assert.equal(needsScrape(saved('2026-12-14T18:30:00Z', { staleSince: 'yesterday' }), afternoon), true, 'showing old times — retry even in afternoon');
});

test('films to check link to the cinema\'s own listing when there is one', () => {
  const item = { canonicalTitle: 'The Fence', scrapedTitle: 'The Fence', cinema: 'Lido Cinemas', category: 'ambiguous' };
  const line = listingUrl => reviewBody({ items: [{ ...item, listingUrl }] }).split('\n').find(l => l.startsWith('- **'));
  assert.equal(line('https://a.com/movies/the-fence'), '- **The Fence** (Lido Cinemas) · [See the listing](https://a.com/movies/the-fence)');
  assert.match(line('https://a.com/crash-(1996)'), /\(https:\/\/a\.com\/crash-%281996%29\)$/);
  assert.equal(line(undefined), '- **The Fence** (Lido Cinemas)');
  assert.equal(line('javascript:alert(1)'), '- **The Fence** (Lido Cinemas)');
});

test('overrides ignore case and punctuation, and a year is more specific', () => {
  const o = { _comment: 'x', 'Crash': 1, 'Crash (1996)': 2, 'Quartet': false };
  assert.equal(findOverride(o, 'CRASH'), 1);
  assert.equal(findOverride(o, 'Crash', { year: '1996' }), 2);
  assert.equal(findOverride(o, 'quartet'), false);
  assert.equal(findOverride(o, 'Heat'), undefined);
});

test('"Wrong film?" issues', () => {
  const body = reply => `### Listing\n\nThe Fox\n\n### Correct film\n\n${reply}\n`;
  assert.deepEqual(parseIssue(body('https://www.themoviedb.org/movie/12345-the-fox?language=en')), { listing: 'The Fox', fix: 12345 });
  assert.deepEqual(parseIssue(body('https://www.themoviedb.org/tv/1920')), { listing: 'The Fox', fix: { id: 1920, type: 'tv' } });
  assert.deepEqual(parseIssue(body('Not a film')), { listing: 'The Fox', fix: false });
  assert.throws(() => parseIssue(body('dunno')), /TMDB link/);
  assert.throws(() => parseIssue('hello'), /listing/);
  // Replaces an existing entry for the same title rather than adding a second
  assert.deepEqual(applyFix({ 'THE FOX': 1, Flow: 2 }, { listing: 'The Fox', fix: 3 }), { Flow: 2, 'The Fox': 3 });
});
