const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeSessions, applyFallback, updateHealth, findOverride } = require('../src/session-data');
const { parseIssue, applyFix } = require('../scripts/apply-match-fix');
const { needsScrape } = require('../scripts/needs-scrape');

const { reviewBody } = require('../scripts/update-issues');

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

test('health counts failed runs and resets on success', () => {
  let h = updateHealth(null, ['A'], new Set(['A']), 't1');
  h = updateHealth(h, ['A'], new Set(['A']), 't2');
  assert.equal(h.cinemas.A.failedRuns, 2);
  assert.deepEqual(updateHealth(h, ['A'], new Set(), 't3').cinemas.A, { lastOk: 't3', failedRuns: 0 });
});

test('a scheduled run skips fresh sessions, unless a cinema failed', () => {
  const now = Date.parse('2026-12-14T20:00:00Z');
  const saved = (generatedAt, cinema) => ({ generatedAt, days: [day('d1', { cinema: 'A', sessions: [], ...cinema })] });
  assert.equal(needsScrape(saved('2026-12-14T18:30:00Z'), now), false);
  assert.equal(needsScrape(saved('2026-12-14T16:00:00Z'), now), true, 'old');
  assert.equal(needsScrape(saved('2026-12-14T18:30:00Z', { staleSince: 'yesterday' }), now), true, 'showing old times');
  assert.equal(needsScrape(saved('2026-12-14T18:30:00Z', { unavailable: true }), now), true, 'showing nothing');
  assert.equal(needsScrape(null, now), true, 'nothing saved');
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
